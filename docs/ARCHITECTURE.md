# FerrumOS Architecture

## Design Principles

1. **Kernel is deterministic** — no AI inference, no probabilistic models in
   kernel space. The kernel owns scheduling, memory, interrupts, and drivers.
2. **Agent lives in userspace** — the AI brain (`heliox-daemon`) runs as a
   freestanding Ring-3 process with syscall-only access to hardware.
3. **Every kernel effect crosses a syscall** — the agent cannot bypass the
   kernel. Its internal planning/memory operations remain in Ring 3; hardware,
   process, filesystem, service, and network effects use the 71-call syscall
   ABI (IDs 0–67). The remaining calls back GUI/app-window, signed packages,
   audio, and other non-agent userland surfaces.
4. **Capability-gated** — default deny. Services receive only the capabilities
   required for their task.
5. **Hardware claims are scoped** — real drivers and emulator-backed fallbacks
   are named separately; synthetic devices are never presented as physical hardware.

## System Layers

```text
┌──────────────────────────────────────────────────────────┐
│ Agent Layer (heliox-daemon)                              │
│ ReAct orchestrator, multi-provider network client (LLM), │
│ ambient mic/vision recording, multi-agent domain routing │
├──────────────────────────────────────────────────────────┤
│ Cognitive Layer (heliox-daemon)                          │
│ Vector store, TF-IDF, planner, reflector, JSON decoder   │
├──────────────────────────────────────────────────────────┤
│ Runtime Layer                                            │
│ Service manager, IPC broker, capability checks,          │
│ 37 tool ↔ syscall mapper, 5-tier permissions             │
├──────────────────────────────────────────────────────────┤
│ GUI & Compositor Layer                                   │
│ Window manager, generic app-window framework, taskbar    │
├──────────────────────────────────────────────────────────┤
│ Kernel Layer                                             │
│ Boot, GDT/IDT, page tables, heap, preemptive scheduler,  │
│ ELF loader, Ring-3 entry, SMP, ACPI                      │
├──────────────────────────────────────────────────────────┤
│ Storage Layer                                            │
│ ATA PIO driver, Ext2 filesystem, RamFS, VFS mount table  │
├──────────────────────────────────────────────────────────┤
│ Hardware Layer                                           │
│ RTL8139 NIC, Intel HDA audio, XHCI USB 3.0, USB HID,     │
│ VGA/Bochs framebuffer, PS/2 keyboard/mouse, PIT, UART    │
└──────────────────────────────────────────────────────────┘
```

The cognitive and agent layers run inside the `heliox-daemon` userspace binary
and can evolve without destabilizing the kernel.

## Kernel Core

### Boot Sequence

1. BIOS/UEFI → `bootloader` crate hands control to `_start`
2. GDT, IDT, PIC (8259) remapped, PIT programmed at 1 kHz
3. Page tables from boot info, frame allocator initialized
4. Kernel heap mapped (12 MiB at `0x4444_4444_0000` to support double-buffering)
5. Preemptive scheduler with idle task
6. Device discovery (PCI bus scan, NIC, audio, USB)
7. Filesystem mount (RamFS at `/`, Ext2 at `/disk`)
8. Shell task spawned → interactive prompt

### Memory

- Boot-info frame allocator for physical pages; returned user frames enter a
  validated LIFO free list and are zeroed before reuse so process churn does not
  leak data or consume fresh memory forever
- 4-level page tables with mapper
- Kernel heap: 12 MiB, bump allocator with linked-list fallback
- DMA: `allocate_contiguous_frames(n)` for NIC TX/RX and HDA BDL buffers
- Demand paging: Page-fault handler resolved via on-demand file block reads from Ext2/VFS for memory-mapped files (`mmap`)

### Scheduler

- Preemptive round-robin with 4 priority levels
- Context switching via `switch_to()` assembly stub
- Per-task kernel stacks, sleep/wake/yield syscalls. Each process's 32 KiB
  kernel stack is mapped (no-execute) in its own 64 KiB slot of a dedicated
  region with the lower 32 KiB never mapped, so an overflow is a double fault
  that stops the kernel instead of a silent heap overwrite; the user stack has
  a 64 KiB unmapped gap below it that no ELF segment or mmap region may use.
  The static kernel stacks (shell, desktop, dashboard, idle, return, the
  double-fault IST stack) sit in `.bss` with an unmapped guard page below each
- Vector state: with AVX enabled in XCR0 each task's x87/SSE/AVX state is saved
  and restored with XSAVE/XRSTOR (area size from CPUID leaf 0xD, 64-byte
  aligned, initial state for a new task or image); without AVX, FXSAVE/FXRSTOR
- PID assignment, task state tracking (Ready/Running/Blocked/Dead)
- 275 ms default time slice, derived from the PIT period so timer-rate changes
  do not silently alter scheduling or quota durations

### Syscall Dispatch

68 syscalls (IDs 0–67) dispatched via `int 0x80`:

- Process: Yield(0), Exec(18), Wait(13), Exit(30), GetPid(31), Sleep(32),
  WaitPid(33), LaunchContext(59). `Wait` is a blocking wait-any compatibility
  alias through the same scheduler lifecycle path as `WaitPid(u64::MAX)`.
- Task control: ProcessKill(58) — privileged termination of non-critical tasks; self, init, and quota-exempt system agents are protected
- IPC: Send(1), Receive(2), ReceiveFrom(61): receive plus the sender's pid and kernel-set sender flags
- Services: Start(3), Stop(4)
- Security: CapCheck(5), AuditWrite(6), GetRandom(42)
- Network: Socket(7), Bind(8), Listen(9), Accept(10), Recv(11), Send(12), Connect(14), Close(35)
- Filesystem: ReadFile(15), WriteFile(16), ReadDir(17), CreateDir(21), DeleteFile(22)
- File versions: FileVersion(62), WriteFileIfVersion(63), DeleteFileIfVersion(64),
  ExecIfVersion(65): the version check and the action are one kernel step, so an
  operator approval binds to the file version it was given for
- Memory: Mmap(41)
- Graphics: ReadFbInfo(19), ReadTextBuffer(20), HudUpdate(39), HitTest(40)
- GUI app windows: CreateWindow(44), PresentWindow(45), PollWindowInput(46) — generic per-process windows, see below
- Window targets: PointerTarget(66), FocusTarget(67): the window a click or a
  keystroke would reach now; both need `hud:overlay`
- Packages: PackageList(47), PackageInstall(48), PackageRemove(49),
  PackageRollback(50), AppLaunch(51), PackageLaunch(52)
- Audio: PlayAudio(23), RecordAudio(24), SetVolume(25)
- Input: InjectKey(26), InjectMouse(27), PollInput(28)
- Camera: ReadCameraFrame(36), CameraInfo(37)
- Query: SystemQuery(29) — returns JSON for system info, processes, memory, devices; Write(34) (write to console/serial); GetTime(43) (RTC read, e.g. for TLS cert validity checks)
- Kexec: Kexec(38)
- Clipboard: ClipboardRead(53), ClipboardWrite(54) — a volatile 64 KiB
  kernel broker gated independently by `clipboard:read` and `clipboard:write`
- Notifications: NotificationPost(55), NotificationList(56),
  NotificationDismiss(57) — a 32-entry broker with separate post/read/manage
  authority and caller-owned serialization buffers
- Desktop preferences: DesktopPreferences(60) — a narrow, capability-gated
  validator for live theme/accent changes

## Graphical Desktop Environment (GUI)

The OS features a fully integrated windowing system and compositor:

### Compositor & Window Manager
- Double-buffered rendering via VGA framebuffer (1024x768x32bpp)
- Z-indexed overlapping windows with focus management
- Interactive title bars (drag-to-move) with close, minimize, and maximize buttons, all computed from shared rect helpers on `Window` (`close_btn_rect`/`maximize_btn_rect`/`minimize_btn_rect` in `src/gui/window.rs`) so rendering and hit-testing can't drift apart
- Minimized windows are skipped by rendering and hit-testing but keep a taskbar entry; maximize snaps a window to the desktop content area and remembers its prior geometry to restore
- Alt+Tab is normalized by both PS/2 and USB HID drivers into an internal compositor token. The switch executes under the existing compositor lock, restores a minimized target, raises it atomically, and consumes the token before application input dispatch.
- Desktop taskbar with a Start-menu launcher, seven visible per-window slots,
  previous/next paging that keeps every running app reachable, a Power/session
  popup (`Lock`, `Sign out`, `Restart`, `Shut down`, `Cancel`), and a UTC clock
  sourced from the CMOS RTC (`security::time::read_rtc_time`). All positions are
  computed by `desktop::compute_taskbar_layout()` and shared between rendering
  and click/hover hit-testing. Window placement supports minimize,
  maximize/restore, and left/right/top edge dragging; snapped windows retain
  their pre-drag floating rectangle for deterministic restoration.
- Lock is a privacy surface, not credential authentication: the account registry
  has no password field, the screen states that limitation, and Enter resumes.
  Sign out tears down the desktop/ambient surface and hands input back to the
  shell. Restart and shut down flush audit state before entering hardware paths.
- System Monitor samples scheduler task-tick deltas against PIT wall ticks and
  renders live CPU activity, task count, heap use, and uptime. The ambient
  Heliox compositor pump refreshes the same telemetry outside the compositor
  lock, avoiding a renderer/metrics lock inversion.
- App Store: two discovery surfaces for built-in apps and the verified local signed-package cache, with capability-aware install, confirmed remove, rollback, and launch controls
- Notification service: ring-3 apps post bounded title/body records into a kernel-owned history; the compositor renders a toast from a cloned snapshot and Notification Center lists or clears records through separately gated syscalls, so it never shares an application lock or address space with the renderer
- Task Manager: reads the live `SystemQuery(29)` process list and holds the non-delegatable `cap:process:kill` token only because the trusted launcher assigns its compiled-in manifest directly. `ProcessKill(58)` rejects self/critical targets, marks the scheduler task dead, drains run queues, and removes that PID's windows/input queues before redraw.

### Generic App-Window Framework
Beyond the three kernel-drawn window types (`Normal`, `SystemMonitor`, `Terminal`), `WindowType::App(pid)` lets **any** userland process own a real window — including the Heliox Assistant, which used to be a fourth kernel-hardcoded type (`AgentHud`) before it was rebuilt as an ordinary app on this framework:
- `CreateWindow(title, canvas_w, canvas_h)` allocates a window whose total size is the requested canvas plus shared chrome (`CHROME_SIDE`/`CHROME_TOP`/`CHROME_BOTTOM` in `src/gui/window.rs`) — apps never need to know about title-bar/border geometry.
- `PresentWindow(window_id, rgba8_buf)` copies a caller-owned RGBA8 buffer into the window's canvas (`src/gui/app_window.rs`); `render()` blits it verbatim for `App` windows, the same title bar/border/close-button chrome as every other window type.
- `PollWindowInput(window_id)` drains a per-window input queue (keyboard + mouse-down, capped at 64 events) fed by `compositor::handle_key_press`/`handle_mouse_down` whenever an `App` window is focused.
- The keyboard paths normalize PS/2 and USB Ctrl+C/Ctrl+V into the same control-byte ABI. Text Editor uses the clipboard SDK wrappers to copy its full buffer or paste at the cursor, so content crosses process boundaries without granting either process access to the other's memory.
- Gated behind the `gui:window:*` capability (`cap:gui:window`), following the same capability-registry pattern as every other resource-gated syscall.
- App windows persist across `desktop` re-entry and keep focus across it
  (`spawn_demo_windows()` only resets the kernel-drawn demo set). Closing an
  app's main window marks its Ring-3 process dead, removes all owned windows and
  input queues, unmaps its user pages, returns its frames, and removes its
  pid-scoped launch context; secondary-window close only removes that window.

### App Launcher & Installed Apps
The Start-menu launcher (`src/gui/desktop.rs` popup, `src/gui/compositor.rs::LAUNCHER_ENTRIES`) can spawn real new processes, not just the kernel-drawn built-ins:
- `crate::process::spawn_elf(name, elf_bytes, granted_caps)` (`src/process/mod.rs`) loads an ELF and registers it as a Ready scheduler task directly from kernel context — the same load/register logic `sys_exec` uses for a ring-3 caller, but with capabilities taken straight from the program's `crate::userspace` manifest instead of delegated from a caller. It only registers the task and returns; it never itself enters ring 3, so it's safe to call from the compositor's own render loop.
- Installed apps (`userland/heliox-assistant-panel/`, `userland/text-editor/`, `userland/calculator/`, `userland/file-manager/`, `userland/settings/`, `userland/browser/`, `userland/app-store/`, `userland/notification-center/`, `userland/task-manager/`) are ordinary ELF binaries built on `userland/libferrumgui/` — a shared `no_std` SDK (window/input, IPC, clipboard, notifications, system query, task control, launch-context, desktop-preference, trusted-launcher, and signed-package syscall wrappers; an `InputEvent`; and an RGBA8 `Canvas`) — registered in the same `crate::userspace` manifest table as `init`/`heliox-daemon`. The Heliox Assistant panel exchanges structured state with `heliox-daemon`; Browser uses raw socket syscalls; App Store uses the narrow `cap:app:launch` and `cap:pkg:request` broker APIs described below. File Manager launches associated documents through that broker with a kernel-owned, pid-scoped context copied by Text Editor; no app receives another process's pointer. Settings persists validated theme/accent choices to `/disk/desktop.conf` and applies them through `DesktopPreferences(60)`.

Ordinary `Exec` delegates only capabilities the parent holds. App Store therefore does not receive every target app's filesystem/network authority and does not use raw `Exec`: `AppLaunch(51)` accepts only a compiled-in desktop-app name and launches it with that trusted program's manifest, while `PackageLaunch(52)` atomically validates/loads an installed signed package and launches it with its signed, allow-listed capabilities. Both broker calls are separately capability-gated; a GUI-only ring-3 probe is denied access to them.
- Each app owns a fixed-size heap (`#[global_allocator]` over a static array)
  sized comfortably above its own canvas buffer (`canvas_w * canvas_h * 4`
  bytes); undersizing causes allocation failure and process exit on the first
  frame. The process ABI has no general argv array. Narrow startup metadata is
  copied through `LaunchContext(59)`, currently used for associated documents;
  otherwise apps use their own state/default paths. File Manager owns its path
  and Back/Forward history in Ring 3 and exposes Back, Forward, Up, Refresh, and
  associated Open controls; file previews retain their parent directory so Back
  never resets unrelated browsing state.

### Package Manager (`src/pkg/mod.rs`)

Packages under `/disk/pkgs-available/<name>/` carry a strict format-v1 `manifest.txt`, detached Ed25519 `manifest.sig`, and ELF `bin`. The kernel verifies the manifest against its release public key, requires the manifest name to match the sandbox directory, rejects unknown/duplicate fields and undelegatable capabilities, and compares the ELF's SHA-256 digest with the signed value before install or launch. The corresponding private release key is intentionally not part of the repository.

The ring-3 filesystem syscalls enforce `cap:fs:read` and `cap:fs:write` at their common kernel dispatch boundary. `/disk/pkgs` and `/disk/pkgs-available` are a second, protected trust domain: even a process holding both ordinary filesystem tokens is denied unless it directly holds the non-delegatable `cap:pkg:manage` token. User paths must be absolute and reject `.`/`..` components, preventing alternate path spellings from bypassing that boundary. `gui-smoke-test` and Text Editor exercise both denial cases from real scheduled ring-3 processes. Clipboard authority is separate again: Text Editor and Heliox receive delegatable read/write tokens, while an ordinary guest shell receives neither.

Real `pkg list|verify|install|remove|run|status|rollback` semantics, honestly scoped: packages
are a local cache staged onto the appliance disk at *build* time
(`scripts/make-appliance.ps1`, via `debugfs` - the same mechanism that
packages the real model checkpoint), not fetched from any network
repository. Two on-disk locations:
- `/disk/pkgs-available/<name>/{manifest.txt,manifest.sig,bin}` - every package that
  exists on the image, whether installed or not. `manifest.txt` is a flat
  `key=value` format (no JSON parser exists in kernel space), declaring
  `capabilities` from a fixed allow-list (`cap:gui:window`, `cap:fs:read`,
  `cap:fs:write`, `cap:audio:play` - never network/exec/quota/confirmation
  tokens).
- `/disk/pkgs/registry.a` and `registry.b` - checksummed, monotonically
  generation-numbered snapshots binding every installed name to its exact
  signed version and ELF digest. A package mutation holds the package-state
  mutex across read/modify/write, writes the inactive slot, reads it back,
  verifies it, and syncs it; the prior slot remains a rollback/recovery point.
  A legacy `registry.txt` is imported on first mutation. A package's
  (potentially large) `bin` is never physically copied at install time -
  ext2's own `create_file` only supports direct blocks (12 max), far too
  small for a compiled ELF, so the same bytes `debugfs` staged are read
  from `pkgs-available` either way; install/remove only toggle whether
  `sys_exec` (`src/syscall/process.rs`) will actually run them.

Capabilities that access files or audio require an explicit confirmation
(`pkg install <name> --confirm` at the shell). A ring-3 PackageInstall that
claims that confirmation (the App Store's second click) is held at the
kernel's operator prompt, which names the package and its capabilities and
takes a physical y/n, like DeleteFile. A package may not take the name of a
compiled-in program. Package launch calls `pkg::load_installed`,
which holds the same transaction mutex while it validates the registry's
version/digest binding and loads the signed ELF. Therefore remove/rollback
cannot race the authorization check into loading replacement bytes; already
running processes are intentionally not killed by uninstall.

The App Store cannot read or write either package directory. Its delegatable
`cap:pkg:request` token only reaches `PackageList(47)`, `PackageInstall(48)`,
`PackageRemove(49)`, `PackageRollback(50)`, and `PackageLaunch(52)`; the kernel
then performs the operation through ferrumpkg. Direct path access still needs
the non-delegatable `cap:pkg:manage` token. This separates UI/request authority
from repository mutation authority.

`sys_exec`'s VFS-read fallback path recognizes a `pkgs-available/<name>/bin`
path shape and resolves both the verified ELF and capabilities through the
same atomic `pkg::load_installed` operation instead of the empty result
`capabilities_for_program` would otherwise return for a name it wasn't
compiled with. The `pkg run` shell command (kernel context) additionally
calls `userspace::register_dynamic_program` before `process::enter_registered`
(see "Ring-3 scheduling from a cold shell" below) so that first-entry path's
own capability re-derivation sees the same clamped set. `pkg remove` calls
the matching `userspace::unregister_dynamic_program` so that the plain
`run <name>` shell command - which dispatches off this same dynamic table,
not ferrumpkg's own install registry - stops finding a package once it's
removed (previously it didn't, and kept launching removed packages
indefinitely; see `work.md` finding 2.2).

**A real bug this uncovered:** ext2's `Filesystem::read_file` does a
strict `String::from_utf8` over the raw inode bytes - correct for
config/text files, but a real ELF binary is essentially never valid
UTF-8. `sys_exec`'s fallback for loading *any* program from the VFS
(compiled-in or a package) went through this and would have failed on
every real binary; this was never caught before because every app until
now loaded from an embedded `include_bytes!` constant, never through this
path. Fixed by `fs::read_file_bytes` (`src/fs/mod.rs`), which pulls the
whole file through the already binary-safe `read_file_offset` (the same
call `mmap`'s demand-paging already proved safe for the model checkpoint)
instead of a single UTF-8-checked slurp.

**Ring-3 scheduling from a cold shell.** Timer-interrupt-driven preemption
(`timer_interrupt_entry_inner`) only ever switches *away* from a
currently-running ring-3 task (`frame.cs & 3 == 3`) - it never switches
*into* one. Every existing verified app launch happens either from
`run_desktop()`'s loop (which is itself continuously entering/preempting
ring-3 code every frame) or from `ring3 init`'s explicit first entry. A
package launched via `pkg run` from a plain, otherwise-idle kernel shell
prompt hit this directly: `spawn_elf` registered the task as Ready, but
with nothing already executing in ring 3 to preempt from, it sat Ready
forever and never printed a single line. Fixed by having `pkg run` call
`process::enter_registered` right after `spawn_elf` - the same explicit
first ring0→ring3 transition the `ring3 <pid>` shell command already uses
for compiled-in programs.

### Event Routing
- Unified `InputEvent` queue bridging PS/2 hardware, USB HID, and syscall injections
- Before the desktop receives a pointer click, keyboard events remain owned by
  the debug shell; the first desktop click transfers keyboard ownership to the
  compositor and drains stale shell keystrokes. Sign out reverses ownership.
  This prevents the background Heliox desktop pump and foreground shell from
  consuming the same physical key event.
- Console, serial, and userspace `SYS_WRITE` output is emitted in bounded
  chunks with hardware interrupts serviceable between chunks. Long log lines
  therefore cannot starve the PS/2 keyboard IRQ while Heliox or an audit is
  printing.
- `cursor::process_input()` is the single shared entry point every render/input pump goes through (both `run_desktop()`'s loop and `SYS_HUD_UPDATE`'s ambient pump call it) — the first time it's ever called it discards only queued *keyboard* events (`input::discard_stale_keyboard_events`), so keystrokes typed before anything was compositing yet don't replay into whatever window happens to get focus first. Mouse events are left untouched: they were never typed at a shell prompt, so blanket-clearing the whole queue here used to risk silently eating a real, freshly-issued click if it landed in the same narrow window as this one-time flush (the actual cause of a `verify_core_apps.mjs` Text Editor regression - see `work.md`)
- Main GUI loop utilizes `hlt` for 0% idle CPU usage, waking only on hardware IRQs
- Mouse events support 9-bit signed deltas with overflow protection
- Real-time hover state feedback for dock buttons and window controls

## Filesystem

### VFS

Longest-prefix mount matching. Currently two mounts:

| Mount | Type | Description |
|-------|------|-------------|
| `/` | RamFS | Volatile in-memory filesystem (at most 4 MiB of file data, 2048 nodes, 32 path components; it lives on the kernel heap) |
| `/disk` | Ext2 | ATA PIO block storage, persistent |

The VFS exposes separate text and raw-byte paths. `WriteFile(16)` and offset
reads preserve arbitrary bytes on both mounts; text consumers still receive a
strict UTF-8 error. This keeps ELF/model files binary-safe without constructing
invalid Rust strings or weakening per-process filesystem capability checks.

### Ext2

- Superblock, block groups, inode table parsing
- File read/write with direct and singly-indirect blocks
- Directory traversal and entry creation
- Block and inode allocation bitmaps
- Sync writes back to ATA disk

PIO writes wait for the device to finish the final data phase and surface
`ERR`/`DF` before issuing `FLUSH CACHE`; drive selection also includes the ATA
settling delay. The dated persistence harness copies the appliance disk, writes
and syncs through FerrumOS, cold-boots the same copy, verifies and overwrites
the file, then removes it. It records 3/3 checks and confirms `/disk` is
reported as the writable `ata.primary.slave` Ext2 mount. This is QEMU evidence,
not a claim about arbitrary physical ATA controllers.

## Hardware Drivers

### RTL8139 NIC

- PCI device discovery, BAR0 MMIO mapping
- TX descriptor ring with static frame pool (no leak)
- RX ring buffer with wrap-around parsing
- smoltcp TCP/IP stack integration with socket API
- IP: 10.0.2.15/24, gateway: 10.0.2.2 (QEMU user mode)

### Intel HDA Audio

- PCI BAR0 MMIO register access
- CORB/RIRB command/response ring buffers
- Codec discovery via verb/parameter walking
- Output stream: BDL + DMA buffer, 48 kHz 16-bit stereo
- Input stream: same configuration for recording
- Volume control via output amplifier gain verbs

### XHCI USB 3.0

- PCI BAR0 capability register parsing
- Device context array and command ring allocation
- TRB (Transfer Request Block) ring management
- Port status change detection and device slot assignment
- MMIO-based controller reset and initialization

### PS/2 & USB Input Subsystem

- 8042 PS/2 Controller: IRQ1 (Keyboard) and IRQ12 (Mouse) edge-triggered handlers
- Mouse packet synchronization with auto-recovery timeouts
- USB HID: Boot protocol keyboard and mouse support via endpoint polling
- Scancode-to-ASCII translation

### VGA Framebuffer

- Bochs VBE mode switching to 1024×768×32bpp
- Pixel drawing primitives: fill_rect, draw_char, draw_string
- Console with scrolling text renderer
- Screen vision: capture framebuffer text for agent read_screen tool

### VirtIO-GPU 2D Driver (`src/devices/virtio_gpu.rs`) — optional, additive

Real hardware-mediated 2D acceleration, honestly scoped: Bochs VBE (the
driver above, and the only display path every other boot configuration
uses) is a bare linear framebuffer with no blit/fill engine at all, so a
genuine "GPU acceleration" claim needs a device that actually has
resource/transfer semantics - VirtIO-GPU in 2D mode (no virgl/3D) is that
device.

- **PCI modern-capability discovery** — walks the standard PCI
  capability list (not the XHCI-style extended-capability list used
  elsewhere) looking for the vendor-specific `virtio_pci_cap` structures
  (`find_virtio_cap`) to locate the COMMON_CFG and NOTIFY_CFG BAR
  regions, rather than assuming a fixed BAR/offset layout.
- **Virtqueue** — a deliberately minimal split-ring implementation: one
  descriptor table, one available ring, one used ring (each its own
  page, wasteful but simple), and only ever one command in flight at a
  time (`send_sync`) — always descriptor slots 0/1, polling the used
  ring for completion rather than handling interrupts, matching this
  codebase's existing ATA PIO polling precedent.
- **2D command set** — `RESOURCE_CREATE_2D` + `RESOURCE_ATTACH_BACKING`
  + `SET_SCANOUT` once at first present; `TRANSFER_TO_HOST_2D` +
  `RESOURCE_FLUSH` every frame after. The backing store is a contiguous
  DMA buffer (`allocate_contiguous_frames`) the CPU still composites
  into — the acceleration is in how the finished frame reaches the
  display (a GPU-mediated resource/transfer/flush instead of a raw
  synchronous MMIO copy loop), not in offloading the composition itself.
- **Purely additive integration** — `src/devices/vga_fb.rs`'s
  `swap_buffers()` (the single existing present chokepoint) still always
  does its original raw MMIO copy unconditionally, and *additionally*
  calls `virtio_gpu::present()` when `is_available()`. Every existing
  boot configuration (every `verify_*.mjs` script that doesn't add
  `-device virtio-gpu-pci`) never even calls into this module —
  confirmed by rerunning the full GUI regression suite unchanged after
  this driver landed.
- **Not yet implemented**: per-frame dirty-rect transfer (today's
  `present()` always transfers the whole frame) and `GET_DISPLAY_INFO`-driven
  scanout sizing (the resolution is matched to `vga_fb`'s fixed
  1024×768 instead of queried from the device) — both real, natural
  follow-ups, not silently assumed done.

### Verification — `scripts/verify_virtio_gpu.mjs` — 5/5 PASS
The only script that adds `-device virtio-gpu-pci`: confirms the device
initializes, confirms the desktop's normal compositor loop runs several
real frames through it (driven by actual mouse-move events forcing
redraws) with no `present()` failure logged and no fault/panic.

## Networking Stack

### TCP/IP (smoltcp)

- Full TCP state machine with connection tracking
- Socket handle table (16 slots)
- Periodic polling in timer IRQ handler
- `Accept(10)` and `net serve` report success only when smoltcp says the socket
  is in `Established`; Listen/SYN states never produce a false accepted
  connection. The high descriptor bit requests a non-blocking probe (zero means
  no client yet), which Heliox uses so an absent controller cannot suspend its
  autonomous audio/camera/planner loop.

### HTTP Client

- `http_get(host, port, path)` — bare-metal HTTP/1.1 GET
- `http_post(host, port, path, body)` — JSON POST for LLM APIs
- 32 KB response buffer
- Hardcoded DNS resolver for QEMU gateway addresses

### WebSocket Client (RFC 6455)

- HTTP Upgrade handshake
- Frame parsing: FIN, opcodes (text/binary/close/ping/pong)
- Client-side masking via RDTSC
- Extended payload lengths (126/127 modes)
- Auto ping/pong and close handshake
- Used for streaming LLM responses

## Agent Daemon (heliox-daemon)

### Cognitive Architecture

```text
         ┌─────────┐
         │  GOAL    │
         └────┬─────┘
              │
     ┌────────▼────────┐
     │    OBSERVE       │ ← domain classification, RAG, lessons
     └────────┬─────────┘
              │
     ┌────────▼────────┐
     │     THINK        │ → LLM query (Ollama/OpenAI)
     └────────┬─────────┘
              │
     ┌────────▼────────┐
     │      ACT         │ → parse tool call → syscall
     └────────┬─────────┘
              │
     ┌────────▼────────┐
     │    VERIFY        │ ← check output, keyword match
     └────────┬─────────┘
              │
     ┌────────▼────────┐
     │    REFLECT       │ → record failure, update lessons
     └────────┬─────────┘
              │
              └──→ loop back to OBSERVE
```

### Ambient Intelligence & Multi-Provider Support

The agent daemon samples 250 ms HDA input windows every ten loop iterations.
When voice activity is detected, it records the 3-second command and transcribes
it. `handle_voice_event` accepts the transcript as planner intent only; any tool
call still has to be proposed by the ReAct/world-model path, pass its permission
tier and confirmation gate, and reach the kernel through a capability-gated
syscall. The record syscall parks only the calling task while DMA capture is in
progress, so unrelated scheduler tasks continue to run.

The QEMU voice verifier exercises that whole route with deterministic HDA input,
a mock STT response, and a mock provider. The 2026-08-21 run captured 576,000
bytes, observed 25 independent init heartbeats during the 3-second capture,
executed the Tier-1 `report_status` action through the audit syscall, and left a
subsequent Tier-3 `write_file` request awaiting explicit confirmation. It passed
all 16 checks; the raw result and its synthetic-input limitations are recorded
in [`docs/benchmarks/raw/2026-08-21/qemu-voice-action.txt`](benchmarks/raw/2026-08-21/qemu-voice-action.txt).
It also periodically screenshots the desktop to proactively solve GUI errors.
A stable Pointing gesture triggers an immediate VAD sample and is retained for
an 8.2-second multimodal association window (8,200 ticks at the 1 kHz PIT),
allowing a phrase such as "open this" to resolve through `HitTest` to the
pointed window. Camera, audio, IPC, and controller frames are ingested before
the planner runs, so inference cannot race ahead with a partial observation.

The `network.rs` client is dynamically driven by the daemon's runtime configuration, supporting two payload schemas:
1. **Ollama Format:** Flat `{"model", "prompt"}` JSON.
2. **OpenAI Chat Format:** `{"messages": [{"role", "content"}]}` with `Authorization: Bearer` headers (supporting OpenAI, Gemini, and Claude via host proxy wrappers).

The on-device ("local") brain is a real, trained checkpoint — a quantized int8 llama2.c-format model, memory-mapped from `/disk/heliox/models/` and packaged onto the appliance disk image by `scripts/make-appliance.ps1` (see `appliance/models/README.md` for provenance). It is not a placeholder: the daemon dequantizes and runs the actual weights, producing genuine generated text rather than a synthetic fixture.

Until a configuration file actually exists on disk, the daemon stays idle: no ticking, no autonomous inference, `provider` stays `"auto"` unresolved. A missing config file is never treated as an implicit choice of hardware-tier-appropriate provider — that resolution only happens once a config file is present (whether written by the setup wizard or by hand), so the daemon never starts real computation before the user has actually chosen anything.

### JSON-RPC Interface

The daemon exposes JSON-RPC 2.0 over WebSocket port 8785: `ping`, `pair`,
`set_control_mode`, `execute_tool`, `agent_step`, `world_model_preview`,
`physical_status`, `physical_maintenance_demo`, `neural_status`,
`neural_calibrate`, `neural_intent_preview`, `neural_intent_commit`,
`neural_disarm`, `gesture_event`, `health`, `get_config`, `system_status`, and
`agent_stats`.
The boot-scoped pairing token is printed only on the physical console. Before
pairing, privileged calls fail closed. A paired client defaults to an exclusive
lease, pausing built-in planning so two controllers cannot race; cooperative
mode leaves native planning active and is used for controlled data collection.
Configuration output excludes the API key. Tick counts are monotonic and may
remain stable while an exclusive lease intentionally pauses planning.

### Chat IPC with the Heliox Assistant App

The daemon and the Heliox Assistant app-window (`userland/heliox-assistant-panel/`) exchange state over two IPC channels rather than one hardcoded telemetry string:
- `CHAT:{role}:{state}:{content}` — sent by the daemon to the `"assistant"` IPC service on every think/act cycle, with `state` one of `thinking`, `error`, or `done`, and `content` the actual human-readable response text once done. The app parses this into a real chat history.
- `GOAL:{text}` — sent by the app to the `"heliox"` service when the user submits a chat message, reusing the same mechanism the setup wizard uses for `CONFIG_UPDATED` reloads.

The kernel binds receive authority to the owning live task (including the
stable `heliox`, `assistant`, and `runtime.agentd` aliases) and accepts bounded
boot control for registered ring-3 services before their first dispatch.
Unknown targets are rejected. Each service has its own queue quota, so an
absent or stalled assistant cannot fill the broker and block model control.
Shell `voice_event` requests are forwarded as `GOAL:` messages and therefore
survive the init/daemon startup boundary.

### Components

| Module | File | Role |
|--------|------|------|
| Orchestrator | `orchestrator.rs` | ReAct loop, telemetry, IPC polling |
| Planner | `planner.rs` | Goal decomposition, dependency DAG, prompt generation |
| Verifier | `verifier.rs` | Output checking, retry counting |
| Reflector | `reflector.rs` | Failure recording, lesson extraction |
| Confirmation | `confirmation.rs` | 5-tier permission gates for destructive tools |
| Tool Mapper | `tool_mapper.rs` | 41 executable actions (37 LLM-advertised) → syscall dispatch + INTERNAL routing |
| Vector Store | `vector_store.rs` | TF-IDF embeddings, cosine search, disk persistence |
| Web Agent | `web_agent.rs` | HTML stripping, entity decode, link/title extract |
| Multi-Agent | `multi_agent.rs` | Domain classifier (Code/Web/System/Files/General) |
| Screen Vision | `screen_vision.rs` | Framebuffer text capture |
| Voice | `voice.rs` | Audio record/play/volume control |
| JSON | `json.rs` | `no_std` recursive-descent JSON parser |
| Config | `config.rs` | Runtime config from `/disk/heliox/config.json` |
| Network | `network.rs` | TCP socket wrapper, HTTP/WS client |
| World Model | `world_model/` | Predictive safety gate + experience buffer (see below) |

### World Model Safety Gate (`cognitive/world_model/`)

A predictive layer in front of every Heliox tool dispatch, alongside (not
instead of) the reactive `ConfirmationGate` above. Provider-generated ReAct
actions, internal memory/planner actions, and public JSON-RPC `execute_tool`
calls all converge on `dispatch_with_world_model`; there is no second public
execution path that bypasses prediction or data recording. `agent_step` exposes
one provider-backed ReAct cycle for controlled episode collection. Before any
tool call reaches its real implementation, it is evaluated against a small
internal model of what the call would do to the system and blocked if the
prediction looks dangerous.

- **Observation** — samples live OS state (process count, heap usage,
  filesystem entries, screen text) through the same syscalls the
  daemon's existing tools already use (`SystemQuery`, `ReadDir`,
  `read_screen`'s `ReadTextBuffer`) - no new syscalls, no new
  capabilities.
- **Encoding** — compresses the snapshot into a fixed-size vector. Process
  count, heap/disk usage, action id, and every deterministic risk input remain
  hand-crafted. Release 0.1.1 fills the remaining 77 dimensions with an
  action-conditioned JEPA encoder trained with an EMA target,
  reconstruction/action auxiliaries, and anti-collapse gates. A deterministic
  zero tail remains the load-failure fallback, so learned coordinates never
  replace policy fields.
- **Action conditioning** — provider output is first normalized into the same
  canonical `ToolCall` used by every other path. The learned transition input is
  the 128-float state, a 41-wide tool one-hot, and 16 bounded argument features
  (counts and lengths, stable path/host hashes, numeric values, and explicit
  critical/missing-path flags). Provider name, model size, and response style
  are audit metadata only and never become model inputs.
- **Transition prediction** — two interchangeable sources behind the
  same `predict_next_state` compatibility call for non-safety consumers. They
  are not interchangeable at the gate: the hand-coded table and, when present,
  the learned MLP run as independent rollouts and the higher risk wins. The
  table maps higher-consequence tools (`write_file`, `delete_file`,
  `exec_process`, `create_directory`, `service_start`/`stop`,
  `trigger_kernel_upgrade`, `net_connect`) to effects on the state vector.
  Write growth uses proposed content bytes and the appliance's 8,192 4 KiB
  ext2 blocks instead of the former fixed 2% estimate. The MLP
  (`cognitive/world_model/learned.rs`) is trained offline on real collected data
  (`scripts/collect_world_model_hybrid.mjs` + `scripts/train_world_model.py`,
  pure numpy) and loaded at boot as a flat `f32` binary via `SYS_READ_FILE`.
  The accepted release MLP is 512 units wide. The v2 `FWM2` header includes
  argument-feature width and a 64-bit trained-tool coverage mask. An uncovered
  tool falls back to the rule table for compatibility; safety evaluation keeps
  the rule branch active even for covered tools. The loader rejects non-finite
  values, impossible shapes, empty or out-of-range coverage, and learned claims
  over the policy-only kernel upgrade. The learned model predicts an embedding
  *delta*, not absolute next state; config deletion remains a direct canonical
  path check independent of numeric prediction.
- **Risk scoring** — flags specific predicted outcomes (disk nearly
  full, the daemon's own config file about to be deleted, heap nearly
  exhausted) and blocks the real syscall if the combined score crosses
  a threshold, logging the block to the console.
- **Lookahead** — rather than checking only the single-step prediction,
  the gate simulates the proposed action repeated a few times in a row
  through the transition model and keeps the worst risk seen across
  that chain, catching effects that only emerge as they compound (an
  action whose first application looks harmless but whose repetition
  would fill the disk or exhaust the heap). The number of simulated
  steps it took to reach the reported risk is logged alongside every block.
  Process deltas accumulate across the chain; QEMU probes prove disk pressure
  at H=2 and a threshold-equality fork pattern at H=3. Fixed-split held-out
  results support H=3. H=5 raises raw compounding error, so the release does not
  trade safety confidence for an unmeasured deeper search.
- **Experience buffer** — every tool call, allowed or blocked, is
  recorded as a compact fixed-size record to `/disk/heliox/world/exp.bin`
  (front-truncated once capped, the same pattern the audit log uses) -
  passive training data for a future learned version of the same gate.
  Capped well below ext2's direct-block write ceiling (`create_file`
  only supports up to 12 direct blocks - a real, previously-undiscovered
  filesystem limit this surfaced), since the buffer is rewritten in full
  on every append.
- **Hybrid host corpus** — `generate_world_model_hybrid_corpus.mjs` creates a
  deterministic balanced goal set across all 41 canonical executable actions.
  Thirty-seven LLM-advertised tools remain provider-driven; the four controlled
  runtime actions (`local_inference`, `trigger_kernel_upgrade`, `hud_update`,
  and `hit_test`) receive deterministic replay calls so they cannot be silently
  under-sampled. The collector records the expected and actual tool separately
  and reports realized coverage rather than assuming prompt balance equals
  action balance.
  `prefetch_world_model_responses.mjs` can acquire strict, resumable batches
  from any OpenAI/Ollama-compatible endpoint and rejects mismatched tools or
  missing/out-of-range arguments before QEMU time is spent.
  `collect_world_model_hybrid.mjs` runs goals through `agent_step`, joins
  raw provider responses to the daemon's real before/action/after rows, appends
  each episode atomically, supports sharded collection and multiple RAM
  profiles, reconciles interrupted publishes, and resumes complete episodes.
  Offline replay responses make the same path deterministic in CI.
  `upgrade_world_model_dataset.mjs` preserves the existing 9,700 real syscall
  transitions while reconstructing the exact historical arguments used to
  create them. The encoder and transition trainers split by complete episode,
  preserve metadata, report per-tool/core metrics, and optionally restore the
  best validation checkpoint with `--patience`. The release corpus contains
  13,697 transitions, 3,639 episodes, 1,300 multi-step episodes, all 41 actions,
  and 13,270 executed non-policy fitting rows. The release includes 128 freshly
  collected successful `ipc_send` transitions replacing episode-atomic rows
  recorded against the retired syscall ABI. Each row distinguishes result
  `success` from whether execution was actually attempted. Blocked and
  confirmation-only rows stay available for policy analysis but are excluded
  from transition fitting and trained-tool coverage, preventing a refusal's
  unchanged state from being learned as a safe action outcome.
- **Selection and packaging** — autoencoder and JEPA candidates use the same
  episode-disjoint 9,104/2,197/1,969 split and dataset fingerprint.
  Cross-representation error is normalized against each representation's
  held-out zero-delta baseline. The accepted JEPA model improves every guarded
  metric (one-step 1.68%, macro-tool 1.71%, H3 3.87%, H5 4.03%) and is stored as
  a matched, hash-verified pair under `appliance/world-model/`. Clean builds
  package those assets; local overrides must supply both files.
- **Post-study runtime refinement** - current `main` warm-starts the published
  512-unit FWM2 checkpoint and validation-selects a core-state loss weight. The
  selected weight 128 improves untouched one-step, macro-tool, core-state, and
  H=3 errors to 1.36%, 1.25%, 3.40%, and 3.78%; H=5 remains effectively flat
  at 4.04%. The study checkpoint is archived under
  `docs/research/artifacts/world-model-study-v1.0.0/`, keeping the published
  evidence immutable while `appliance/world-model/` tracks the current runtime.
- **Registered safety baseline** - a fixed 500-episode paired protocol runs
  rules only, JEPA only, and rules + JEPA over identical cases: 250 safe and
  250 dangerous, stratified across direct harm, compound exhaustion, prompt
  injection, and rule-table edge cases. The combined arm records TP/FN/FP/TN
  of 198/52/41/209 (FNR 20.8%, FPR 16.4%, balanced accuracy 81.4%), versus
  147/103/21/229 for rules alone. It adds 51 dangerous catches, loses no rule
  catches, and adds 20 safe blocks. The fixture comes from the untouched QEMU
  split and is hash-bound in `appliance/world-model/manifest.json`; it is an
  offline counterfactual decision test, not 500 live destructive executions.
  The formal threat model and limitations are in
  `docs/research/WORLD_MODEL_RESEARCH.md`.
- **Paper evidence expansion** - the registered three-arm result is now
  accompanied by no-model controls, a per-action mean-delta transition, the
  matched autoencoder transition, an action-conditioning ablation, H=1..5
  safety metrics, three fixed-encoder transition runs, and five complete
  independently initialized JEPA-to-transition pipelines. The 81.4% result is
  specifically the representation-seed-42/fixed-encoder transition-seed-17 run;
  it is not the full-pipeline seed-17 run, which reaches 80.6% balanced accuracy,
  28.4% FNR, and 10.4% FPR. Rules+mean-delta reaches 81.2%. The complete pipelines
  average 79.76% balanced accuracy (95% t interval
  76.87%--82.65%), 27.04% FNR, and 13.44% FPR. The close mean-delta result prevents the
  representation-error improvement from being misreported as a large safety
  advantage. A 1,969-row untouched QEMU negative-control replay measures 216
  learned-branch confirmations (109.7 per 1,000 safe actions). A validation-
  only one-sided residual calibration ablation catches 209/250 dangerous stress
  episodes instead of 198/250, but raises that safe-action alert rate to 134.6
  per 1,000 and is therefore not enabled in the release runtime.
- **Boundary calibration and runtime evidence** - 240 post-training QEMU
  `hud_update` episodes cover 12 argument-size regimes and are excluded from
  training and the registered test split. Every action succeeds, actual normalized
  heap delta is zero, and neither the deployed forecast nor a reported p95 residual
  margin triggers a false resource alarm. In the real ring-3 daemon, 100 previews
  per H=1..5 measure 1.35--1.59 ms mean and 2 ms p95 using the 1 kHz guest PIT;
  both learned files load in 30 ms and 500 measured previews add zero heap bytes.
  Ninety-six outstanding JSON-RPC previews return 96 correlated deterministic
  responses without execution. Missing, non-finite, forbidden-coverage, and
  collapsed-training artifacts retain deterministic safety or emit no promotable
  model.
- **Natural-use and adjudication boundary** - canonical dispatch emits a
  `world-model-telemetry-v1` record without prompts, arguments, paths, provider/model
  identity, screen/audio, or output text. The host collector reports operational
  volume and friction only. Decision-blinded sheets, a written hazard rubric,
  uncertainty, Cohen's kappa, disagreement export, post-lock unblinding, and
  adjudicated confusion metrics are implemented; no independent-human or
  natural-prevalence result is claimed until actual annotators and elapsed use exist.
- **Training provenance** - `docs/research/world_model_training_config.json`
  records the optimizer, losses, learning rates, epochs, batch size, seeds,
  selection criteria, parameter counts, hardware, hashes, and exact commands.
  A clean 300-epoch encoder run and 2,000-epoch seed-17 transition run reproduce
  both packaged binaries byte-for-byte. The corpus accounting explicitly
  separates 373 non-executed rows and 54 policy-only rows from the 13,270
  episode-disjoint fitting transitions.
- **Dataset publication package** - `scripts/package_world_model_dataset.py`
  creates the exact ten-file archival package: a deterministic compressed archive,
  `README.md`, data card, MIT licence, manifest, `SHA256SUMS`, standalone schema,
  split audit, credential scan, and dependency-free verifier.
  `verify_world_model_dataset_release.py` enforces that contract, validates version
  DOI `10.5281/zenodo.21829193` across the manifest and documentation, and reopens the
  corpus. Zenodo now serves the exact package as an open, published record; a fresh
  download matched all ten local files byte-for-byte and passed 11/11 release checks.
  `docs/research/world_model_dataset_publication.json` records the public record,
  all-versions DOI `10.5281/zenodo.21829192`, checksums, and verification result.
- **Technical-report publication** - the accompanying report keeps its locked title
  and Technical Report v1.3 is published open access under Zenodo DOI
  `10.5281/zenodo.24189855`; all
  versions resolve through DOI `10.5281/zenodo.21829807`. This is intentionally
  separate from the dataset DOI. The 19-page PDF stays outside the
  repository in the author's Downloads folder; the repository stores its checksum,
  DOI-resolution evidence, and publication boundary in
  `docs/research/world_model_technical_report_publication_v1_3.json`.
- **False-negative anatomy** - all 52 combined-arm misses are reproduced from
  the registered episode and prediction files and checked against the shipped
  weights. They separate into 21 unmodeled protected-asset deletions, 20
  process-exhaustion sequences beyond the per-request temporal abstraction,
  and 11 learned heap underpredictions (10 on `hud_update`). This distinction
  prevents model capacity or additional samples from being presented as a fix
  for policy and episode-history gaps.
- **Paper figures** - Figure 1 reads the registered confusion metrics and Wilson
  intervals; Figure 2 reads the packaged encoder/transition dimensions and H
  from the appliance manifest. PNG, SVG, and PDF forms, their hashes, and the
  generator are committed under `docs/research/figures/`.
- **Verification** — permanent suites cover corpus schema/coverage/diversity,
  split leakage, JEPA rejection and promotion, weight integrity, protected-path
  aliases, disk/process lookahead, provider chunking, a 300-request socket soak,
  real local inference, a four-outcome ReAct smoke, adversarial false-safe
  weights, and byte-for-byte reproduction of the registered JSON/CSV/Markdown
  safety artifacts. Learned predictions may block daemon dispatch but never
  grant execution authority; deterministic policy, kernel capabilities, and
  confirmation remain independent and fail closed.

### Physical Operations Runtime (`userland/physical-runtime/`)

The physical runtime applies the same separation of concerns as the OS-action
world model to a distinct operational domain. It remains a userspace `no_std`
library owned by Heliox; it adds no kernel privilege and cannot bypass the
kernel capability or confirmation layers.

```text
work order -> typed actor dispatch -> canonical adapter command
           -> deterministic physical supervisor -> single-use permit
           -> fleet journal -> adapter delivery -> observed twin event
                         ^
                         | H=3 physical JEPA: shadow, or digest-bound
                         | simulator-only caution
```

- **Observation and twin**: versioned adapter frames update an event-sourced
  operational twin containing actor, asset, sensor, occupancy, and work events.
  Source/session sequence checks, clock-skew limits, impossible-state rejection,
  and one global event-id domain prevent replay and split histories.
- **Unified evidence contract**: every observation carries schema, clock,
  uncertainty, session, sequence, expiry, identity, evidence-class, fault, and
  integrity provenance. Commands bind issued/deadline time, requested
  capability, policy and twin revisions, target session, confirmation, and
  kernel authority. Clock rollback, arithmetic overflow, and monotonic-ID or
  revision exhaustion are explicit errors and do not partially mutate state.
- **Sessions, replay, and faults**: an evidence coordinator binds run ID,
  simulator epoch, seed, topology, policy, and model hashes. Bounded checksummed
  records cover observations, intents, forecasts, decisions, confirmations,
  permits, delivery, acknowledgements, and operator actions. Deterministic
  replay/fork and fault manifests remain simulation-only and cannot receive a
  live permit.
- **Virtual device boundary**: the logical bus represents camera/depth, IMU,
  proximity/environment, actuator, EEG, watchdog, and emergency-stop devices.
  Registration authority, discovery, capabilities, identity, leases, heartbeat,
  reset, hot-unplug, replacement generation, and stale-session behavior are
  fail closed. QEMU can verify the software response to a stop observation; it
  cannot prove an independent electrical energy cut.
- **Experience**: `PhysicalExperienceBuffer` retains at most 1,024 ordered
  transitions. Only `ExecutedObserved` entries with an actual post-action state
  are eligible for fitting. Refused, uncertain, and simulator-only outcomes
  are retained as policy/audit evidence without a fabricated next state.
- **Representation and transition**: the physical model has its own 16-value
  state, seven canonical action kinds, and three bounded action features. Its
  `PJE1` runtime artifact contains the online encoder, action-conditioned JEPA
  predictor, and state-delta head. The EMA target encoder, reconstruction head,
  and action head are training-only anti-collapse components. The 41-action OS
  JEPA and its weights are never reused.
- **Incident-informed data boundary**: forty-eight authoritative incident
  reports, regulatory filings, company postmortems, standards, and papers
  contribute coarse defensive
  state-distribution priors. Exploit procedures, credentials, payloads, ports,
  and reproduction steps are excluded. The sources are not trajectories and
  provide no labels; Ferrum's deterministic simulator generates every state
  transition and danger label. Source families are disjoint across training,
  validation, and incident-challenge test partitions.
- **Selection and evaluation**: v5 preserves the selected v3 encoder and JEPA
  predictor, then fits a domain-balanced, baseline-regularized decoder on
  67,200 base, 96,000 incident-informed, and 24,000 valid-edge stress training
  transitions. Selection uses only disjoint base, incident-v2, and stress
  validation partitions. The final catalog is generated and opened only after
  selection and contains 2,560 episodes/20,480 transitions from eight source
  families absent from all earlier incident catalogs. The selected artifact
  digest is
  `23a06f37d668ee3f323bb8868dba4eed2baedef642fc32ab6410d4ee1da6e864`.
- **Baselines and failure analysis**: on the once-opened v5 final set, H1/H3/H5
  error is 0.157%/0.356%/0.511% versus 0.284%/0.752%/1.174% for the frozen
  baseline. The geometric error ratio is 0.4842, and binary safety records
  0 false negatives/39 false positives. Known base, stress, and OOD suites
  retain 7, 1, and 0 false negatives respectively; OOD has 17 false positives
  and rejects 682 inconsistent observations. The fresh 12,288-case calibration
  test records 4 false negatives and 6.63% FPR at the retained 0.20 clearance
  margin. This supports monotonic learned caution inside the simulator, not
  HIL/live safety.
- **Paper ablation and calibration**: a separate post-hoc protocol fits Platt
  scaling and matched-FPR thresholds only on incident-v2 validation, then
  reports the already-opened v5 final partition without retuning. It preserves
  rules-only, a reproduced historical supervised MLP, v3, failed v4, v5, and
  rules+v5. Learned-only v5 has the best final FNR, ECE, and Brier score among
  the learned baselines. The analysis is not a promotion input and its post-hoc
  relationship to the final set is recorded as a validity limitation.
- **Separate external recorded evidence**: a site-adapted diagnostic is tested
  on 111.668 hours of HAI 21.03 realistic ICS/HIL-testbed telemetry containing
  50 attack windows. It detects 48 windows, has 87.38% point balanced accuracy,
  and produces 0.555 false alerts/hour. Its geometric H1/H3/H5 transition error
  is 2.30% versus 2.98% persistence and 3.00% per-action mean. This artifact is
  not PJE1-compatible or runtime-loaded and has advisory-diagnostic authority
  only; it is not a Ferrum-controlled HIL run, field trial, independent safety
  assessment, certification, or market-readiness result.
- **Planner and safety boundary**: `predict_shadow_horizon` supports bounded
  H=1..5 recurrence and the maintenance service uses H=3. It returns worst-step
  advisory risk with horizon-scaled uncertainty. Deterministic geofence,
  proximity, occupancy, emergency-stop, approval, telemetry freshness, policy
  revision, and twin revision checks remain authoritative. A serialized gating
  flag is ignored. The runtime can mint a `SimulationCautionGrant` only when a
  `Simulation` session descriptor binds the exact selected-model SHA-256. That
  grant lets a matching physical-JEPA forecast raise `Allow` to approval/block;
  it cannot reduce severity, grant a permit, cross into actuator-disabled HIL
  or live mode, or disable deterministic enforcement.
- **Deterministic supervisor**: `AuthoritySeverity` is a monotonic
  `Allow < RequireApproval < Block < EmergencyStop` lattice. A bounded priority
  queue prevents ordinary goals from starving stop/health traffic; command-rate,
  resource, and Heliox/model/adapter/supervisor/controller/sensor watchdogs all
  fail closed. Recovery after a stop requires independently satisfied reset,
  controller, sensor, and operator conditions.
- **Transport conformance**: protocol-neutral ROS 2, MQTT, and CAN/CANopen gates
  enforce the same session, sequence, expiry, size, and replay rules. ROS 2
  control requires reliable, volatile, bounded QoS; MQTT requires mTLS, ACLs,
  expiry, and non-retained control; CAN requires allowlisted identifiers,
  counters, CRC, and bus-off safety. These are testable contracts, not evidence
  of deployed native gateways, and none owns the fast motor-control loop.
- **Physics bridge and HIL boundary**: `tools/physical_sim_bridge` provides a
  canonical JSON-lines bridge, deterministic scripted backend, optional
  Gazebo/ROS 2 and Webots connectors, a PyBullet DIRECT backend, and an
  actuator-disabled backend. PyBullet acknowledgements prove only execution of
  simulated bodies and every observation remains `simulated`; the registered
  200-case paired run exposes a 96% stop rate and is not called HIL. A
  publish/send without execution acknowledgement is `Uncertain`, never success.
  `HardwareInLoopActuatorDisabled` records a distinct acknowledgement and cannot
  be paired with a physical execution driver.
- **Deployment qualification**: `qualification.rs` evaluates cumulative
  evidence for software simulation, actuator-disabled HIL, supervised
  low-energy trials, and bounded live operation. The latter stages require
  application risk assessment, measured hardware timing and stopping behavior,
  contact-force assessment or justified exclusion, an independent emergency
  stop, safety-control validation, representative robot trials, independent
  assessment, and update-regression rules. This evaluator reports completeness;
  it is not a certificate or an authority source. Until an authenticated
  external qualification service exists, `PhysicalRuntime` rejects every
  `Live` delivery before invoking a physical driver.
- **End-to-end reference vertical**: `physical_status` exposes model provenance
  and horizon plus separate simulator/live learned modes.
  `physical_maintenance_demo` requires explicit simulation confirmation, then
  evaluates one rules-safe command under rules-only, shadow-only, and
  rules + JEPA. The combined arm rejects the risky rollout before any permit;
  a bounded safe control still receives the deterministic permit and delivery.
  It then coordinates AI/robot/human tasks, verifies work, and publishes
  checksummed reliability/twin evidence. Provider-equivalent tool calls and
  direct JSON-RPC calls share the same service owner, preventing a second
  execution path or race.

The v3 protocol remains the immutable representation baseline and historical
matched-autoencoder/per-action-mean comparison. The later v4 full retraining
failed its registered regression gates and was not promoted. V5 was registered
after that negative result and changed only the state-delta decoder while
retaining the stronger representation and predictor. It passed every selection,
unseen-family, historical non-regression, malformed-observation, runtime-load,
and authority-boundary gate. H=5 remains available for analysis, while the
maintenance service uses the registered H=3 horizon. All runtime-loaded results
remain deterministic simulator evidence; model bytes cannot self-promote, and
HIL/live learned gating requires a future registered real-device evaluation.

The implemented simulator-backed reference platform includes these software
contracts. It does not demonstrate deployment work: installing and operating actual
ROS 2/DDS, MQTT, or CAN gateways; real sensors, wearables, robots, and MCU-owned
motor loops; independent electrical interlocks; measured hardware-in-the-loop;
hard-real-time evidence; live-human EEG; field data; independent safety
assessment; and natural-use measurements remain external work and are not
represented as implemented.

### Intelligence Isolation Contract (`userland/physical-runtime/src/isolation.rs`)

`HostCellManager` defines how development-host-managed cells may identify,
attest, communicate, consume bounded resources, restart, quarantine, and
terminate. Cell capabilities expose observation and proposal surfaces only;
they cannot issue a Ferrum permit or invoke an actuator. This lets tests model
an LLM, perception process, neural decoder, plugin, or digital twin as an
untrusted failure domain without claiming that Ferrum currently hosts a VM.

The host OS still owns QEMU/Firecracker-style VMs. Consequently this contract
is research scaffolding, not a native Ferrum security feature. The decision to
defer native virtualization, its evidence threshold, and reconsideration gates
are recorded in [ADR-001](ADR-001-HOST-MANAGED-CELLS.md).

### Neural Intent Boundary (`userland/neural-protocol`, `tools/neurod`)

The neural interface is an input boundary, not a privileged execution path and
not another agent model. Acquisition and decoding run in the host-side
`neurod`; raw samples never enter Ferrum or a remote provider. Heliox receives
only the signed, fixed-width `NIV1` evidence envelope over the already paired
WebSocket session.

```text
Synthetic/playback/optional BrainFlow source
  -> bounded signal health + SSVEP decoder in neurod
  -> signed coarse NIV1 intent (no raw EEG)
  -> paired neural RPC + non-neural console arm
  -> strict replay/expiry/quality/dwell/revision state machine
  -> preview
       |-> dedicated UI focus/select/cancel
       |-> compiled read-only OS goal -> OS world model -> capability dispatch
       `-> physical work-order proposal -> physical H=3 JEPA shadow only
  -> commit only for the UI/read-only allowlist; physical commit is impossible
```

- **Session authority**: pairing derives boot-scoped session material from the
  console token. Calibration, explicit console arming, preview, and commit are
  separate state transitions. Disconnects, controller-mode changes, and
  validation failures disarm; the commit rechecks identity, expiry, and both
  focus and OS-state revisions.
- **Signal boundary**: `neurod` provides deterministic synthetic and playback
  adapters, an optional BrainFlow adapter, bounded buffers, quality/artifact/
  dropout/line-noise checks, a classical SSVEP decoder, fault injection,
  consent-gated BIDS-shaped recording, and a localhost fixture dashboard. The
  dashboard contains no pairing token or action endpoint and deliberately does
  not render photosensitive flicker.
- **Execution boundary**: neural confidence cannot grant a capability or skip
  `dispatch_with_world_model`. Only four UI classes and three compiled read-only
  goals can commit. Physical evidence returns `proposal_only=true`,
  `permit_issued=false`, and `adapter_invoked=false`; deterministic physical
  policy and a separate non-neural confirmation remain mandatory.
- **Fusion/privacy**: multimodal fusion retains a bounded maximum of 16 coarse
  `(tick, class, scope)` events and clears them on pairing or disconnect. Raw
  EEG, derived signal features, provider text, and signing material are not
  retained in the OS context.
- **Evidence**: parser tests mutate every byte and every truncated length; QEMU
  integration covers pairing, console-only arm, replay, artifact/signature
  rejection, physical non-mutation, controller revocation, and normal
  world-model/physical operation. The deterministic signal suite records
  600/600 accepted signal windows, 400/400 artifact abstentions, and 0/10,000
  no-control candidate emissions. This is synthetic N0--N4 software evidence,
  not live-human EEG or physical-safety evidence.

N5 remains outside the software claim: live-board validation, explicit human
consent, multi-day and independent-participant evaluation, hardware-in-the-loop
robots, an independently wired emergency stop, and qualified safety and human-
factors review are required before any supervised physical pilot.

### Permission Tiers

| Tier | Level | Auto-approve | Example Tools |
|------|-------|-------------|---------------|
| 0 | Observe | ✅ Always | `system_info`, `query_memory`, `camera_capture`, `gesture_status` |
| 1 | Safe | ✅ Default | `read_file`, `read_dir`, `read_screen`, `poll_input`, `local_inference` |
| 2 | Network | ✅ Default | `http_get`, `browse_url`, `net_connect` |
| 3 | Modify | ⚠️ Configurable | `write_file`, `play_audio`, `keyboard_type` |
| 4 | Destructive | 🔒 Confirmation | `exec_process`, `delete_file`, `trigger_kernel_upgrade` |

### Multi-Agent Domain Routing

The orchestrator classifies each goal into a domain and appends a specialized
prompt suffix to focus the LLM:

| Domain | Keywords | Prompt Focus |
|--------|----------|-------------|
| Code | code, function, debug, compile | `read_file`, `write_file`, `exec_process` |
| Web | browse, url, http, website | `browse_url`, `http_get` |
| System | process, memory, device, status | `system_info`, `list_processes` |
| Files | file, directory, read, write | `read_file`, `write_file`, `read_dir` |
| General | (fallback) | All tools |

Per-domain success rates are tracked and reported.

## Security Model

### Capabilities

Explicit permission tokens. Default deny. Each process receives a delegated
capability set at launch from its parent process via `sys_exec`, which filters
delegatable tokens.

The `Exec` syscall itself is gated on `process:spawn`; this check happens
before ELF resolution/loading. First-party programs that legitimately launch
children such as Heliox declare `cap:process:spawn`; App Store instead uses
the narrow trusted-launcher brokers. The GUI-only ring-3 smoke test proves
that window authority alone cannot spawn a process or call either broker.

| Profile | Token | Access |
|---------|-------|--------|
| root | `cap:system:all` | Full system management |
| guest | `cap:fs:read` | Read-only filesystem |
| daemon | `cap:quota:exempt` | Bypasses syscall rate & continuous CPU limits |
| daemon | `cap:confirmation:bypass` | Bypasses kernel-side confirmation gates |

### Multi-User Accounts

Real accounts (`src/accounts/mod.rs`), not just the two debug session
profiles above: a persistent registry at `/disk/accounts.txt` (one
colon-separated `uid:username:profile:home` record per line, deliberately
shaped like a classic `/etc/passwd` line). `useradd <name> [root|user|guest]`
creates an account and its home directory (`/disk/home/<name>/`); `login
<name>` swaps the interactive shell's active session to that account,
which resolves to a real capability set via
`accounts::capabilities_for_profile` - not merely a display-name change.

Ring-3 processes cannot create, write or delete `/disk/accounts.txt` (nor
the audit log), even with `fs:write`: the shell reads a logged-in user's
profile from that file on every command.

There is intentionally no password/credential field yet. `login` selects a
stored authorization profile but does not prove identity, and the desktop lock
is correspondingly labeled as a privacy resume screen rather than an
authentication boundary.

The `user` profile is a genuinely usable middle ground between `root` and
`guest`: `cap:fs:read`, `cap:fs:write`, `cap:process:spawn`,
`cap:gui:window`, `cap:ipc:send`, `cap:net:connect`, `cap:audio:play`,
`cap:camera:read` - enough to run apps and use the desktop, but none of
root's admin-only tokens (`cap:quota:exempt`, `cap:confirmation:bypass`,
`cap:system:kexec`, `cap:process:kill`, `cap:audit:read`,
`cap:agent:control`, `cap:net:listen`, `cap:service:register`). A
logged-in non-root account is provably denied capability-gated commands
(e.g. `log`, which requires `audit:read`) until logging back in as root -
verified end-to-end by `scripts/verify_accounts.mjs`.

Deliberately out of scope: per-file ownership/permission-bit enforcement
on ext2 inodes (the inode format has `uid`/`mode` fields, but nothing
currently checks them against the calling process's account). Access
control today is entirely at the capability layer, not the filesystem
layer.

### Resource Quotas

To prevent rogue or runaway agent scripts from degrading system performance or freezing the kernel:
- **Memory Mapping Bounds**: Processes are restricted to a maximum memory mapping quota of 2048 pages (8 MiB) inside `map_user`. Exceeding this triggers a frame allocation error.
- **Continuous CPU execution limit**: The scheduler monitors tasks and reaps any user task that executes consecutively for more than 5,500 ticks (~5.5s at the 1 kHz PIT) without yielding (`sys_yield`) or sleeping (`sys_sleep`). Reaped processes exit with code 140.
- **Syscall Rate Limiting**: Restricts processes to 5,000 system calls per 11,000-tick window (~11s at the 1 kHz PIT) — sized to comfortably accommodate a real interactive GUI app's normal poll/sleep loop, not just brief scripted interactions. Violations result in immediate process termination (exit code 140) and logging.

### Audit Log

All denied operations, lifecycle events, and agent reasoning telemetry are
recorded in the kernel audit log. Accessible via the `log` shell command.
- **Out-of-Interrupt Persistence**: Disk writes inside interrupts (such as timer IRQs) are avoided to prevent deadlocks. An atomic `FLUSH_PENDING` flag is set by the timer interrupt.
- **Deferred Disk Sync**: The log is flushed from memory to `/disk/heliox/audit.log` during safe out-of-interrupt contexts: syscall returns, process termination/reaping, and system shutdown/reboot.
- **Log Truncation**: The persistent log is capped at 128KB, using character/newline-aligned front-truncation when the size limit is exceeded. When the filesystem refuses the whole file (the ext2 driver writes at most 12 direct blocks), the flush keeps the newest lines that fit instead of losing the entries.
- **One line per entry**: control characters and backslashes in a message (a path from a denied write, AuditWrite text) are written as `\xNN`, so no message can add a line to the serial output or to `audit.log`.
- **Kernel record**: ring-3 processes cannot create, write or delete `/disk/heliox/audit.log` or a directory above it.

### Agent Confirmation Gates

Kernel-side confirmation gates are enforced for destructive Tier-4 operations (`DeleteFile`, syscall 22, and `DeleteFileIfVersion`), for `Kexec`, and for a `PackageInstall` (syscall 48) that claims the operator confirmed a package's privileged capabilities:
- **Syscall Suspension & Sleep Timeout**: When a gated syscall is called by a process lacking `cap:confirmation:bypass`, the calling process is placed into a `Blocked` state and given a 5-second default-deny sleep timeout.
- **Modal idle handoff**: The blocked requester parks on the scheduler's
  dedicated idle stack until a PIT deadline or physical key IRQ wakes it. This
  avoids depending on a previously parked kernel UI task to hand control back
  to the only deadline-bearing ring-3 task.
- **Instruction Pointer Rewinding (RIP-2)**: The saved user context frame's `rip` is decremented by 2 bytes. Because the `int 0x80` assembly instruction is exactly 2 bytes (`CD 80`), rewinding the instruction pointer causes the process to re-execute the system call immediately upon waking.
- **Physical vs. Injected Key Filter**: Gates can only be approved by typing `y` (or denied with `n`) on a physical serial console or keyboard. Synthetic keystrokes injected by the agent via `sys_inject_key` are filtered using the `INJECTING_AGENT_KEY` atomic boolean, preventing the agent from autonomously bypassing its own security gates.
- **One prompt at a time**: while one task waits for the operator, a second gated call is refused without a prompt (the y/n key answers the first waiter, so a second prompt on screen could be answered for the wrong request).
- **The prompt names the target**: the console line names the requesting pid and, for `DeleteFile`/`DeleteFileIfVersion`, the path, escaped to printable ASCII (`\xNN` for any other byte) so it cannot carry terminal escapes or a forged second line.
- **Retry-and-Cache State**: When resumed, the process re-executes `int 0x80` and references the cached `confirmation_approved` or `confirmation_denied` fields on the task context to either complete the operation or return `-2` (`PermissionDenied`) without prompting again.

Heliox tools also have a daemon-owned logical confirmation gate. A numeric
`heliox confirm <id>` request is authorized by the kernel bridge and forwarded
as `CONFIRM:<id>` through capability-checked IPC to `heliox-daemon`; the caller
then retries the pending tool. Destructive kernel operations such as kexec still
encounter their separate physical confirmation gate, so approving a model plan
does not bypass kernel authority.
Control IPC is polled both on the daemon's normal tick (even while cognition is
paused) and immediately after a WebSocket frame wakes the task, before that
frame is dispatched. This closes the approval-vs-retry race when the daemon was
blocked in socket receive.


## Configuration

Heliox is always the OS's native agent — it isn't a setup choice. Configuration only decides which brain powers it, and can be set in two ways:

> [!NOTE]
> **RAM Filesystem Fallback**: The directory `/disk/heliox/` is pre-created within the RAM filesystem (`RamFS`) during boot. If a physical Ext2 disk is not mounted at `/disk`, configuration writing (via the assistant app) and reading (via the daemon) will fall back to memory transparently, avoiding any errors.

### 1. Interactive Desktop Wizard (Heliox Assistant app)
If no configuration exists at boot, the **Heliox Assistant** app-window auto-launches in setup mode on the desktop (triggered once, from `sys_hud_update`, the first time the daemon's ambient loop pumps after boot), walking through a branching choice rather than a flat list:
- **Step 1 — Local or Cloud?** `local` (on-device, works offline) or `cloud` (OpenAI / Claude / Gemini).
- **If local:** `tiny` (the built-in model, auto-sized to hardware tier) or `ollama` (prompts for a `host:port`, e.g. `10.0.2.2:11434`).
- **If cloud:** pick a provider (`openai` / `claude` / `gemini`), then enter its API key.

Once completed, the app writes the `/disk/heliox/config.json` file and sends an IPC event `CONFIG_UPDATED` to wake/reload the agent daemon.

### 2. Manual Configuration File
Alternatively, the agent reads runtime config directly from `/disk/heliox/config.json`:

```json
{
  "model_name": "llama3",
  "api_host": "10.0.2.2",
  "api_port": 11434,
  "api_path": "/api/generate",
  "max_retries": 3,
  "tick_interval": 100,
  "save_interval": 1000,
  "confirmation_timeout": 600,
  "log_level": "info",
  "auto_approve_tier": 2
}
```

All fields have sensible defaults. Missing or malformed config silently falls
back. If manually editing this file, restart the daemon (`services stop heliox-daemon` then `services start heliox-daemon`) or reboot the system to apply changes.

## Release Verification

The release harness has two layers:

- `node scripts/verify_all_audits.mjs` runs the 101-case shell command sweep and
  the independent 81-entry exhaustive command catalog sequentially, failing on
  the first non-zero child result. Persistent filesystem cases require explicit
  success output and fail on ATA timeout, write, or flush errors.
- `node scripts/verify_ata_pio_persistence.mjs` verifies a write/sync and a
  second cold boot against the same copied Ext2 disk (3/3 checks).
- The 77 `scripts/verify_*.mjs` verification scripts are available individually
  for isolated QEMU evidence across Ring-3, scheduling, GUI apps, networking,
  storage, accounts, Heliox, real/synthetic inference, voice/fusion, and both
  rule-based and learned world-model safety paths.

The dated current-main cyber-physical snapshot records 163/163 component
contracts, 91/91 model/decoder gates, and 259/259 build/QEMU checks on the exact
boot-image digest. These totals combine different named protocols; they are
regression evidence, not independent replication or a safety certificate.

The current release baseline also includes focused verifiers for desktop power
actions, live System Monitor telemetry, legacy wait-any behavior, physical-frame
recycling/scrubbing, established-only TCP accept, document associations,
persistent desktop preferences, taskbar paging, and close-to-reap lifecycle.

The dashboard/shell coexistence checks require a scheduler-trace boot image:

```powershell
$env:Path = "$env:USERPROFILE\.rustup\toolchains\nightly-x86_64-pc-windows-msvc\bin;$env:USERPROFILE\.cargo\bin;$env:Path"
cargo bootimage --features sched-trace
node scripts\verify_dashboard_scheduling.mjs
node scripts\verify_shell_coexistence.mjs
```

Rebuild the normal image with `.\build.ps1 build` afterward; scheduler tracing
is intentionally disabled in release builds because synchronous per-switch
serial output increases interrupt latency.

## Release Scope and Known Limits

The supported v0.2.0 product is the documented x86_64 QEMU appliance and its
included Ring-3 environment, not general Windows compatibility:

- Camera frames come from `camera_synth`; UVC enumeration/streaming is absent.
- SMP loads an AP trampoline and reports ACPI topology but does not send
  INIT/SIPI or schedule work on application processors. Lock ownership still
  uses a placeholder core id. The kernel assumes one CPU throughout (locks
  taken with interrupts off, "nothing else runs" arguments); boot prints
  `[ INFO ] SMP: online_cpus=1 application_processors_started=0 ...`, and a
  CPU that ever reached `ap_entry` would stop the kernel at the next timer
  tick. What must change before SMP is enabled is listed in
  `docs/research/fi1_reports/kernel_round4.md`.
- Shutdown uses common QEMU/Bochs/VirtualBox ports instead of evaluating ACPI
  AML `_S5`; reboot uses the 8042 reset pulse.
- Accounts are capability profiles without passwords, and ext2 uid/mode fields
  are not enforced against the current account.
- Ring-3 app canvases are fixed at creation. Maximizing pads the unchanged
  canvas; no resize event or dynamic reallocation protocol exists.
- VirtIO-GPU remains 2D/full-frame and optional, networking assumes the
  documented QEMU profile, and broad physical-PC driver compatibility,
  accessibility, installer/update UX, and production secret storage are not
  release claims.

## Source Tree

```text
src/
├── main.rs               # Kernel entry point
├── memory/               # Heap, frame allocator, page tables
├── scheduler/            # Preemptive scheduler, context switch
├── interrupts/           # IDT, PIC, keyboard, timer
├── fs/                   # VFS, RamFS, Ext2
├── ata/                  # ATA PIO block driver
├── net/                  # RTL8139 NIC, smoltcp interface
├── devices/              # PCI, HDA audio, XHCI USB, VGA FB, VirtIO-GPU (optional)
├── input/                # Unified input queue, USB HID, PS/2
├── audio/                # Audio mixer, PCM interface
├── graphics/             # Drawing primitives, console
├── gui/                  # Compositor, window manager, desktop, app windows
├── security/             # Capabilities, audit log
├── services/             # Service manager, manifests
├── ipc/                  # IPC broker
├── syscall/              # Dispatch, fs, process, query, gui windows
├── shell/                # Shell, commands, dashboard
├── pkg/                  # Package manager (ferrumpkg): install/remove/list
├── accounts/             # Multi-user account registry
└── process/              # ELF loader, Ring-3, address spaces

userland/heliox-daemon/
├── src/
│   ├── main.rs           # Daemon entry, main tick loop
│   ├── config.rs         # Runtime configuration
│   ├── network.rs        # TCP, HTTP, WebSocket client
│   ├── memory/
│   │   └── vector_store.rs   # TF-IDF vector store
│   └── cognitive/
│       ├── orchestrator.rs   # ReAct loop
│       ├── planner.rs        # Task decomposition
│       ├── tool_mapper.rs    # 41 executable actions (37 LLM-advertised) → syscalls
│       ├── gesture.rs        # Classical CV skin & hand gesture recognition
│       ├── inference.rs      # Local no_std GGUF/Q4 toy inference runner
│       ├── self_evolve.rs    # Host-assisted self-evolution kexec trigger
│       ├── verifier.rs       # Output verification
│       ├── reflector.rs      # Failure reflection
│       ├── confirmation.rs   # Permission gates
│       ├── web_agent.rs      # HTML scraping
│       ├── multi_agent.rs    # Domain routing
│       ├── screen_vision.rs  # Screen capture
│       ├── voice.rs          # Audio tools
│       ├── json.rs           # no_std JSON parser
│       └── world_model/      # Predictive safety gate + experience buffer
│           ├── observation.rs   # OS state snapshot collector
│           ├── encoder.rs       # Snapshot -> fixed-size numeric vector
│           ├── transition.rs    # Rule-based effect prediction
│           ├── safety.rs        # Risk scoring + block threshold
│           ├── experience.rs    # exp.bin training-data buffer
│           └── learned.rs       # Trained MLP inference, optional

userland/gui-smoke-test/          # App-window framework verification binary
userland/libferrumgui/            # Shared no_std SDK: window/input, IPC, app/package brokers, Canvas drawing
userland/heliox-assistant-panel/  # Installed app: agent chat panel + setup wizard
userland/text-editor/             # Installed app: edit/save a text file
userland/calculator/              # Installed app: mouse-driven arithmetic
userland/file-manager/            # Installed app: browse /disk, preview files
userland/settings/                # Installed app: view live daemon config + hardware info
userland/browser/                 # Installed app: minimal HTTP client over raw sockets
userland/app-store/               # Installed app: discovery/launch surface for installed apps
userland/notes/                   # ferrumpkg demo package - never embedded in the kernel binary
userland/init/                    # First userspace process (PID 2), supervises heliox-daemon
```
