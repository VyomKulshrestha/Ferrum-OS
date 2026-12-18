// ============================================================================
// FerrumOS - GUI Compositor
// ============================================================================

use alloc::string::String;
use alloc::vec::Vec;
use spin::Mutex;
use crate::gui::window::Window;
use crate::gui::desktop;
use crate::gui::cursor;
use crate::devices::vga_fb::FRAMEBUFFER;

static LOCK_SCREEN_RENDERED: core::sync::atomic::AtomicBool =
    core::sync::atomic::AtomicBool::new(false);

/// Current framebuffer dimensions, or a sane fallback if it isn't up yet.
fn fb_dims() -> (u32, u32) {
    let fb_guard = FRAMEBUFFER.lock();
    match fb_guard.as_ref() {
        Some(fb) => (fb.width, fb.height),
        None => (1024, 768),
    }
}

/// Toggle a window between its normal size and filling the desktop
/// content area (below the top status strip, above the dock). Saves the
/// pre-maximize rect so restoring puts it back exactly where it was.
///
/// Note: an `App` window's canvas buffer does not resize with it - the
/// extra area is simply background-colored padding around the unchanged
/// canvas. Notifying an app of a resize so it can re-present at the new
/// size is not wired up yet; this is a cosmetic limitation, not a
/// correctness one (present() still validates against the original
/// canvas_w * canvas_h, so nothing can read/write out of bounds).
fn toggle_maximize(state: &mut CompositorState, idx: usize) {
    let (fb_w, fb_h) = fb_dims();
    let win = &mut state.windows[idx];
    if win.maximized {
        if let Some((rx, ry, rw, rh)) = win.restore_rect.take() {
            win.x = rx;
            win.y = ry;
            win.width = rw;
            win.height = rh;
        }
        win.maximized = false;
        win.snapped = false;
        crate::serial_println!("[desktop] restored window id={}", win.id);
    } else {
        // A snapped window already retains its original floating geometry.
        // Do not replace that with the half-screen rect when maximizing it.
        if !win.snapped {
            win.restore_rect = Some((win.x, win.y, win.width, win.height));
        }
        let top_margin = 60; // below the status strip
        let bottom_margin = 60; // above the dock
        win.x = 0;
        win.y = top_margin;
        win.width = fb_w;
        win.height = fb_h.saturating_sub(top_margin + bottom_margin);
        win.maximized = true;
        win.snapped = false;
    }
}

#[derive(Clone, Copy)]
enum EdgePlacement {
    Left,
    Right,
    Maximized,
}

/// Place a dragged window against a desktop edge while retaining the exact
/// floating rect captured when the drag began. App-owned canvas dimensions
/// stay fixed, matching the existing maximize behavior documented above.
fn apply_edge_placement(state: &mut CompositorState, idx: usize, placement: EdgePlacement) {
    let (fb_w, fb_h) = fb_dims();
    let top_margin = 60;
    let bottom_margin = 60;
    let content_h = fb_h.saturating_sub(top_margin + bottom_margin);
    let half_w = fb_w / 2;
    let restore_rect = state.drag_restore_rect;
    let win = &mut state.windows[idx];

    win.restore_rect = Some(restore_rect);
    win.y = top_margin;
    win.height = content_h;
    match placement {
        EdgePlacement::Left => {
            win.x = 0;
            win.width = half_w;
            win.maximized = false;
            win.snapped = true;
            crate::serial_println!("[desktop] snapped window id={} left", win.id);
        }
        EdgePlacement::Right => {
            win.x = half_w;
            win.width = fb_w.saturating_sub(half_w);
            win.maximized = false;
            win.snapped = true;
            crate::serial_println!("[desktop] snapped window id={} right", win.id);
        }
        EdgePlacement::Maximized => {
            win.x = 0;
            win.width = fb_w;
            win.maximized = true;
            win.snapped = false;
            crate::serial_println!("[desktop] snapped window id={} maximized", win.id);
        }
    }
}

/// Identifier of the taskbar button currently under the
/// cursor, if any. Used by `render_taskbar` to highlight the
/// hovered button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoverTarget {
    None,
    /// Opens/closes the launcher popup.
    StartButton,
    ExitButton,
    /// A per-window taskbar entry, keyed by window id (replaces the old
    /// fixed Terminal/SysMon/Jarvis buttons - the taskbar now has one
    /// button per actually-open window instead of 3 hardcoded ones).
    TaskbarWindow(u64),
    /// Scroll the visible taskbar window range without changing window focus.
    TaskbarPrevious,
    TaskbarNext,
    /// Close button of the window with this id.
    WindowClose(u64),
    WindowMaximize(u64),
    WindowMinimize(u64),
    /// An entry in the open launcher popup, by index into `LAUNCHER_ENTRIES`.
    LauncherEntry(usize),
    /// An entry in the power/session popup, by index into `POWER_ENTRIES`.
    PowerEntry(usize),
}

/// Everything the launcher can open: the 3 kernel-drawn built-ins, plus
/// real installed apps spawned via `crate::process::spawn_elf` (see
/// `launch_installed_app` below).
pub const LAUNCHER_ENTRIES: [&str; 11] = [
    "Terminal",
    "System Monitor",
    "Heliox Assistant",
    "Text Editor",
    "Calculator",
    "File Manager",
    "Settings",
    "Browser",
    "App Store",
    "Notification Center",
    "Task Manager",
];

pub const POWER_ENTRIES: [&str; 5] = ["Lock", "Sign out", "Restart", "Shut down", "Cancel"];

/// Launch one of the real installed apps (the launcher entries beyond the
/// 3 kernel-drawn built-ins) directly from kernel context. Mirrors what
/// `sys_exec` does for a ring-3 caller, but with capabilities taken
/// straight from the program's manifest instead of delegated from a
/// caller - there is no ring-3 "caller" here, the launcher acts on the
/// user's behalf the same way `bootstrap_init()` does for `init` at boot.
/// Pid of a process whose *next* `CreateWindow` call should not steal
/// focus (see `launch_assistant_panel_if_unconfigured`'s doc for why).
/// One-shot: consumed by `app_window::create_window` via
/// `take_suppress_focus_steal`.
static SUPPRESS_FOCUS_STEAL_PID: Mutex<Option<u64>> = Mutex::new(None);

/// Checked by `app_window::create_window`: true if `pid`'s window should
/// not take focus away from whatever is already focused. Clears the flag
/// either way, so it only ever applies to that process's next window.
pub fn take_suppress_focus_steal(pid: u64) -> bool {
    let mut guard = SUPPRESS_FOCUS_STEAL_PID.lock();
    if *guard == Some(pid) {
        *guard = None;
        true
    } else {
        false
    }
}

fn launch_installed_app(program_name: &str) -> Option<u64> {
    let elf_bytes: &[u8] = match program_name {
        "text-editor" => crate::userspace::TEXT_EDITOR_ELF,
        "calculator" => crate::userspace::CALCULATOR_ELF,
        "file-manager" => crate::userspace::FILE_MANAGER_ELF,
        "heliox-assistant-panel" => crate::userspace::HELIOX_ASSISTANT_PANEL_ELF,
        "settings" => crate::userspace::SETTINGS_ELF,
        "browser" => crate::userspace::BROWSER_ELF,
        "app-store" => crate::userspace::APP_STORE_ELF,
        "notification-center" => crate::userspace::NOTIFICATION_CENTER_ELF,
        "task-manager" => crate::userspace::TASK_MANAGER_ELF,
        _ => return None,
    };
    let caps = crate::userspace::capabilities_for_program(program_name);
    match crate::process::spawn_elf(program_name, elf_bytes, &caps) {
        Ok(pid) => {
            crate::serial_println!("[launcher] spawned {} as pid {}", crate::syscall::escape_printable(program_name), pid);
            Some(pid)
        }
        Err(e) => {
            crate::serial_println!("[launcher] failed to spawn {}: {}", crate::syscall::escape_printable(program_name), e);
            None
        }
    }
}

pub struct CompositorState {
    pub windows: Vec<Window>,
    pub focused_idx: Option<usize>,
    pub drag_active: bool,
    pub drag_start_mx: u32,
    pub drag_start_my: u32,
    pub drag_start_wx: u32,
    pub drag_start_wy: u32,
    /// Original floating geometry for the active drag. Edge placement stores
    /// this instead of the cursor-shifted edge geometry so Restore is useful.
    pub drag_restore_rect: (u32, u32, u32, u32),
    pub needs_redraw: bool,
    /// What the cursor is currently hovering over. Used by
    /// the taskbar to highlight buttons and by the window
    /// close button to turn red.
    pub hover: HoverTarget,
    /// Which taskbar button is currently being pressed (left
    /// mouse held down on it).
    pub pressed: HoverTarget,
    /// Whether the Start-button launcher popup is open.
    pub launcher_open: bool,
    /// Whether the Power-button session popup is open.
    pub power_menu_open: bool,
    /// Modal privacy pause. Keyboard and pointer events cannot reach apps
    /// until Enter resumes the session.
    pub session_locked: bool,
    /// First window represented by a visible taskbar slot. Kept separate
    /// from z-order so paging never raises or minimizes a window by itself.
    pub taskbar_offset: usize,
}

lazy_static::lazy_static! {
    pub static ref COMPOSITOR: Mutex<CompositorState> = Mutex::new(CompositorState {
        windows: Vec::new(),
        focused_idx: None,
        drag_active: false,
        drag_start_mx: 0,
        drag_start_my: 0,
        drag_start_wx: 0,
        drag_start_wy: 0,
        drag_restore_rect: (0, 0, 0, 0),
        needs_redraw: true,
        hover: HoverTarget::None,
        pressed: HoverTarget::None,
        launcher_open: false,
        power_menu_open: false,
        session_locked: false,
        taskbar_offset: 0,
    });
}

lazy_static::lazy_static! {
pub static ref CPU_HISTORY: Mutex<[u8; 20]> = Mutex::new([0; 20]);
}

static MONITOR_SAMPLE: Mutex<(u64, u64, u8)> = Mutex::new((0, 0, 0));

struct TerminalWriterHelper<'a> {
    content: &'a mut Vec<u8>,
}

impl<'a> core::fmt::Write for TerminalWriterHelper<'a> {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        self.content.extend_from_slice(s.as_bytes());
        Ok(())
    }
}

fn system_monitor_snapshot() -> (u8, usize, usize, usize) {
    let (used, _) = crate::memory::heap::heap_stats();
    let total = crate::memory::heap::HEAP_SIZE;
    let tasks = crate::scheduler::list_tasks();
    let task_ticks = tasks.iter().map(|task| task.ticks).sum::<u64>();
    let wall_ticks = crate::scheduler::total_ticks();
    let mut sample = MONITOR_SAMPLE.lock();
    let elapsed = wall_ticks.saturating_sub(sample.0);
    let busy = task_ticks.saturating_sub(sample.1);
    let cpu_load = if elapsed > 0 {
        ((busy.saturating_mul(100) / elapsed).min(100)) as u8
    } else {
        sample.2
    };
    *sample = (wall_ticks, task_ticks, cpu_load);
    (cpu_load, used, total, tasks.len())
}

pub fn update_system_monitor() {
    // Gather heap/scheduler state before taking the compositor lock. Process
    // lifecycle paths sometimes take those subsystem locks before touching
    // windows; preserving that order prevents monitor refresh deadlocks.
    let (cpu_load, used, total, tasks_count) = system_monitor_snapshot();
    let mem_mb = used / (1024 * 1024);
    let total_mb = total / (1024 * 1024);
    static LIVE_MONITOR_LOGGED: spin::Once = spin::Once::new();
    LIVE_MONITOR_LOGGED.call_once(|| {
        crate::serial_println!(
            "[desktop] system monitor live cpu={} memory={}/{}MB tasks={}",
            cpu_load,
            mem_mb,
            total_mb,
            tasks_count
        );
    });

    {
        let mut history = CPU_HISTORY.lock();
        for i in 0..19 {
            history[i] = history[i + 1];
        }
        history[19] = cpu_load;
    }

    let mut state = COMPOSITOR.lock();
    if let Some(win) = state.windows.iter_mut().find(|w| w.id == 1) {
        win.content.clear();
        use core::fmt::Write;
        let mut writer = TerminalWriterHelper { content: &mut win.content };
        let _ = write!(
            &mut writer,
            "CPU Usage: {}%\nMemory: {}MB / {}MB\nTasks: {} Active\n\nLive scheduler and heap telemetry",
            cpu_load, mem_mb, total_mb, tasks_count
        );
        state.needs_redraw = true;
    }
}

pub fn spawn_terminal() {
    let mut state = COMPOSITOR.lock();
    if let Some(idx) = state.windows.iter().position(|w| w.id == 2) {
        let w = state.windows.remove(idx);
        state.windows.push(w);
        let new_idx = state.windows.len() - 1;
        state.focused_idx = Some(new_idx);
        state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
    } else {
        let mut w2 = Window::new(2, crate::gui::window::WindowType::Terminal, "TERMINAL", 450, 150, 400, 400, 0x001A1A1A);
        w2.content.extend_from_slice(b"FerrumOS:~$ ");
        state.windows.push(w2);
        state.focused_idx = Some(state.windows.len() - 1);
        state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
    }
    state.needs_redraw = true;
}

pub fn spawn_sys_mon() {
    let mut state = COMPOSITOR.lock();
    if let Some(idx) = state.windows.iter().position(|w| w.id == 1) {
        let w = state.windows.remove(idx);
        state.windows.push(w);
        let new_idx = state.windows.len() - 1;
        state.focused_idx = Some(new_idx);
        state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
    } else {
        let mut w1 = Window::new(1, crate::gui::window::WindowType::SystemMonitor, "SYSTEM MONITOR", 100, 100, 300, 200, 0x001E1E1E);
        w1.content.extend_from_slice(b"CPU Usage: 0%\nMemory: 0MB / 0MB\nTasks: 0 Active\n\n  --- CPU Load History ---");
        state.windows.push(w1);
        state.focused_idx = Some(state.windows.len() - 1);
        state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
    }
    state.needs_redraw = true;
}

pub fn init() {
    // Nothing to do for MVP init, structures are lazy_static
}

/// Mark the desktop dirty after an out-of-band service event such as a new
/// notification. Rendering happens later in the normal compositor pump.
pub fn request_redraw() {
    COMPOSITOR.lock().needs_redraw = true;
}

pub fn spawn_demo_windows() {
    let (cpu_load, used, total, tasks_count) = system_monitor_snapshot();
    let mut state = COMPOSITOR.lock();
    // Remember what was focused before resetting the demo windows, so a
    // pre-existing app window that had focus keeps it (matched by id,
    // since indices shift once the demo windows are pushed back on).
    let previously_focused_id = state.focused_idx.and_then(|i| state.windows.get(i)).map(|w| w.id);

    // Reset the kernel-drawn demo windows only. App windows (owned by a
    // userland process, e.g. via CreateWindow) are not part of this fixed
    // demo set and must survive re-entering the desktop, the same way a
    // real desktop doesn't close your open apps when it redraws.
    state.windows.retain(|w| matches!(w.win_type, crate::gui::window::WindowType::App(_)));

    let mut w1 = Window::new(1, crate::gui::window::WindowType::SystemMonitor, "SYSTEM MONITOR", 100, 100, 300, 200, 0x001E1E1E);
    w1.content.extend_from_slice(
        alloc::format!(
            "CPU Usage: {}%\nMemory: {}MB / {}MB\nTasks: {} Active\n\nLive scheduler and heap telemetry",
            cpu_load,
            used / (1024 * 1024),
            total / (1024 * 1024),
            tasks_count
        )
        .as_bytes(),
    );

    let mut w2 = Window::new(2, crate::gui::window::WindowType::Terminal, "TERMINAL", 450, 150, 400, 400, 0x001A1A1A);
    w2.content.extend_from_slice(b"FerrumOS:~$ ");

    state.windows.push(w1);
    state.windows.push(w2);
    // Keep focus on a pre-existing app window if it had it; otherwise
    // default to the terminal, by actual index rather than a hardcoded
    // position (pre-existing app windows shift where it lands in the vec).
    state.focused_idx = previously_focused_id
        .and_then(|id| state.windows.iter().position(|w| w.id == id))
        .or_else(|| state.windows.iter().position(|w| w.id == 2));
    state.taskbar_offset = state
        .taskbar_offset
        .min(state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS));
    state.needs_redraw = true;
}

/// heliox-assistant-panel checks for /disk/heliox/config.json itself at
/// startup and shows its own setup wizard when it's missing - auto-launch it
/// here so first boot still prompts for setup without the user having to
/// know to open it from the launcher, matching the old kernel-drawn
/// AgentHud's auto-spawn-on-missing-config behavior.
///
/// Deliberately NOT called from `spawn_demo_windows` (which runs inside
/// `gui::init()`, itself called from `main.rs` well before
/// `scheduler::init()`): `launch_installed_app` -> `spawn_elf` ->
/// `scheduler::register_user` silently no-ops while `SCHEDULER_INIT` is
/// still false, so a process spawned that early gets a process-table entry
/// and a loaded ELF but is never actually added to any run queue - it just
/// sits forever, invisible to `schedule_next()`. The kernel-drawn AgentHud
/// never hit this because it was just a `Window` struct pushed into
/// `state.windows`, not a real scheduled process.
///
/// Also NOT called directly from `main.rs` right after `scheduler::init()`
/// (an earlier version of this fix did exactly that): the scheduler being
/// *initialized* isn't the only requirement - a process spawned that early
/// still has to share the CPU with whatever `init` does immediately after
/// `ring3 init` dispatches to it, and competing with `init`'s own startup
/// work (e.g. `scripts/verify_inference.mjs`'s test-mode-4 setup) starved
/// it of scheduling time before it ever ran at all. The actual call site is
/// `sys_hud_update` (`src/syscall/hud.rs`), guarded to fire exactly once,
/// the first time heliox-daemon's ambient loop pumps the HUD - by then the
/// system is well past the fragile early-boot window.
pub fn launch_assistant_panel_if_unconfigured() {
    if crate::fs::read_file("/disk/heliox/config.json").is_err() {
        // Opportunistic, out-of-band launch (from `sys_hud_update`, not a
        // user click) - unlike every other launcher entry, there's no
        // explicit user intent behind this one. It shouldn't steal focus
        // (and, since new windows all share the same default screen
        // position, visually cover) whatever app the user - or, as
        // `verify_app_window.mjs` found, a test app like gui-smoke-test -
        // already had open and focused.
        // The kernel chooses this launch (once per boot, when the operator
        // has not configured Heliox yet), so the panel is the operator's.
        if let Some(pid) = launch_installed_app("heliox-assistant-panel") {
            crate::ipc::mark_operator_panel(pid);
            *SUPPRESS_FOCUS_STEAL_PID.lock() = Some(pid);
        }
    }
}

pub fn render() {
    let (hover, pressed, cursor_x, cursor_y, cursor_left) = {
        let state = COMPOSITOR.lock();
        if !state.needs_redraw {
            return;
        }
        let cursor = crate::gui::cursor::CURSOR.lock();
        (
            state.hover,
            state.pressed,
            cursor.x,
            cursor.y,
            cursor.left_down,
        )
    };

    // 1. Clear to Desktop Background
    desktop::render_background();

    // 2. Draw Windows from back to front, skipping minimized ones (they
    //    keep a taskbar entry but are not on screen). The hover state
    //    tells the window renderer whether its close/maximize/minimize
    //    buttons are being hovered so they can change colour.
    let state = COMPOSITOR.lock();
    let focused_idx = state.focused_idx;
    for (i, window) in state.windows.iter().enumerate() {
        if window.minimized {
            continue;
        }
        let focused = focused_idx == Some(i);
        let close_hovered = matches!(hover, HoverTarget::WindowClose(id) if id == window.id);
        let maximize_hovered = matches!(hover, HoverTarget::WindowMaximize(id) if id == window.id);
        let minimize_hovered = matches!(hover, HoverTarget::WindowMinimize(id) if id == window.id);
        window.render(focused, close_hovered, maximize_hovered, minimize_hovered);
    }
    let launcher_open = state.launcher_open;
    let power_menu_open = state.power_menu_open;
    let session_locked = state.session_locked;
    drop(state);

    // 3. Draw Taskbar (with hover/press state for the
    //    buttons).
    desktop::render_taskbar(hover, pressed, cursor_x, cursor_y, cursor_left);

    // 3b. Draw the launcher popup on top of everything but the cursor, if
    // the Start button toggled it open.
    if launcher_open {
        desktop::render_launcher(hover);
    }

    if power_menu_open {
        desktop::render_power_menu(hover);
    }

    // Draw HUD overlay on top of taskbar/windows (but below cursor)
    draw_hud_overlay();

    // Newest notification remains visible until the user clears it from the
    // Notification Center. The history itself is owned by the broker.
    draw_notification_toast();

    // Modal by design: nothing from the underlying session remains visible
    // and app input is blocked by every handler below.
    if session_locked {
        desktop::render_lock_screen();
        if !LOCK_SCREEN_RENDERED.swap(true, core::sync::atomic::Ordering::SeqCst) {
            crate::serial_println!("[desktop] privacy screen rendered");
        }
    }

    // 4. Mark the cursor as dirty so the main loop redraws
    //    it on top of the new content.
    cursor::mark_dirty();

    COMPOSITOR.lock().needs_redraw = false;
}

fn draw_notification_toast() {
    let Some(notification) = crate::notification::newest() else { return };
    let (fb_w, _) = fb_dims();
    let width = 330u32;
    let x = fb_w.saturating_sub(width + 18);
    let y = 70u32;
    crate::graphics::fill_rect(x, y, width, 66, 0x00202A36);
    crate::graphics::draw_line(x, y, x + width - 1, y, 0x0000CCAA);
    crate::graphics::draw_line(x, y + 65, x + width - 1, y + 65, 0x0000CCAA);
    crate::graphics::draw_line(x, y, x, y + 65, 0x0000CCAA);
    crate::graphics::draw_line(x + width - 1, y, x + width - 1, y + 65, 0x0000CCAA);
    let title: String = notification.title.chars().take(36).collect();
    let body: String = notification.body.chars().take(48).collect();
    crate::graphics::draw_string(x + 12, y + 12, &title, 0x00FFFFFF, 0x00202A36);
    crate::graphics::draw_string(x + 12, y + 36, &body, 0x00AAB8C4, 0x00202A36);
}

/// Helper to hit test overlapping windows, returning window ID and title.
pub fn hit_test(mx: u32, my: u32) -> (u64, alloc::string::String) {
    hit_test_exclude(mx, my, false)
}

/// What a click at (`mx`, `my`) lands on: the top visible window there, its
/// owner pid (0 for the kernel-drawn terminal and monitor) and the position
/// relative to the window's origin; the desktop (window 0) otherwise. A
/// click the operator approved is bound to this (fi1 K2).
pub fn pointer_target(mx: u32, my: u32) -> crate::input::ClickTarget {
    let state = COMPOSITOR.lock();
    for window in state.windows.iter().rev() {
        if window.minimized || !window.contains_point(mx, my) {
            continue;
        }
        let owner = match window.win_type {
            crate::gui::window::WindowType::App(pid) => pid,
            _ => 0,
        };
        return crate::input::ClickTarget {
            window: window.id,
            owner,
            rel_x: mx - window.x,
            rel_y: my - window.y,
        };
    }
    crate::input::ClickTarget { window: 0, owner: 0, rel_x: mx, rel_y: my }
}

/// The window keyboard input reaches now (fi2 Q-J2c): the focused window,
/// its owner pid (0 for kernel-drawn windows) and a zero position; window 0
/// when nothing is focused or the privacy lock is up (keys then reach no
/// window). Typed text the operator approved is bound to this.
pub fn focus_target() -> crate::input::ClickTarget {
    let state = COMPOSITOR.lock();
    let none = crate::input::ClickTarget { window: 0, owner: 0, rel_x: 0, rel_y: 0 };
    if state.session_locked {
        return none;
    }
    let Some(window) = state.focused_idx.and_then(|idx| state.windows.get(idx)) else {
        return none;
    };
    let owner = match window.win_type {
        crate::gui::window::WindowType::App(pid) => pid,
        _ => 0,
    };
    crate::input::ClickTarget { window: window.id, owner, rel_x: 0, rel_y: 0 }
}

/// Helper to hit test overlapping windows. `exclude_hud` is unused now that
/// the kernel-drawn Agent HUD window is retired (kept as a parameter since
/// `hit_test` below is a thin wrapper over this and existing callers pass
/// the old `false`/`true` distinction).
pub fn hit_test_exclude(mx: u32, my: u32, _exclude_hud: bool) -> (u64, alloc::string::String) {
    let state = COMPOSITOR.lock();
    for window in state.windows.iter().rev() {
        if window.minimized {
            continue;
        }
        if window.contains_point(mx, my) {
            return (window.id, window.title.clone());
        }
    }
    (0, alloc::string::String::from("desktop"))
}


/// Render the transparent HUD overlay (waveform + pointing landmarks + suggestions).
pub fn draw_hud_overlay() {
    if !crate::syscall::hud::HUD_ENABLED.load(core::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let state = crate::syscall::hud::HUD_STATE.lock();
    let visible = (state.flags & 1) != 0;
    if !visible {
        return;
    }
    let listening = (state.flags & 2) != 0;
    let pointing = (state.flags & 4) != 0;

    // 1. Draw Waveform Panel at the bottom (just above the dock)
    let start_x = 256u32;
    let base_y = 700u32;
    // Translucent panel background for the waveform (XRGB black, alpha=120)
    crate::graphics::fill_rect_alpha(start_x - 10, base_y - 85, 512 + 20, 95, 0x0011111d, 120);
    
    for i in 0..64 {
        let amp = state.waveform[i] as u32;
        let h = (amp * 80) / 255;
        let x = start_x + (i as u32) * 8;
        let color = if listening { 0x0000FFFF } else { 0x00777777 }; // Cyan if listening, Gray if not
        if h > 0 {
            for dx in 0..6 {
                crate::graphics::draw_line(x + dx, base_y - h, x + dx, base_y, color);
            }
        }
    }

    // 2. Draw Pointing Reticle & Landmarks
    if pointing {
        let px = state.point_x as u32;
        let py = state.point_y as u32;
        // Draw crosshair lines
        crate::graphics::fill_rect_alpha(px.saturating_sub(10), py.saturating_sub(1), 20, 2, 0x00FF0000, 180);
        crate::graphics::fill_rect_alpha(px.saturating_sub(1), py.saturating_sub(10), 2, 20, 0x00FF0000, 180);
        
        // Landmark dots
        for i in 0..state.landmark_count as usize {
            if i < 8 {
                let lx = state.landmarks[i][0] as u32;
                let ly = state.landmarks[i][1] as u32;
                if lx > 0 || ly > 0 {
                    crate::graphics::fill_rect_alpha(lx.saturating_sub(2), ly.saturating_sub(2), 5, 5, 0x0000FF00, 220);
                }
            }
        }
    }

    // 3. Draw Suggestion Bubble at the top
    let len = state.suggestion_len as usize;
    if len > 0 && len <= 128 {
        if let Ok(text) = core::str::from_utf8(&state.suggestion[..len]) {
            let (fb_w, fb_h) = fb_dims();
            let max_text_bytes = (fb_w.saturating_sub(20) / 8) as usize;
            let mut display_len = core::cmp::min(text.len(), max_text_bytes);
            while display_len > 0 && !text.is_char_boundary(display_len) {
                display_len -= 1;
            }
            let display_text = &text[..display_len];
            let text_width = (display_text.chars().count() as u32).saturating_mul(8);
            let bubble_w = text_width.saturating_add(20).min(fb_w);
            let bubble_h = 32.min(fb_h);
            let bubble_x = fb_w.saturating_sub(bubble_w) / 2;
            let bubble_y = 80.min(fb_h.saturating_sub(bubble_h));
            
            crate::graphics::fill_rect_alpha(bubble_x, bubble_y, bubble_w, bubble_h, 0x001A1A2E, 160);
            
            // Draw border lines
            crate::graphics::fill_rect_alpha(bubble_x, bubble_y, bubble_w, 1, 0x004E4FEB, 180);
            crate::graphics::fill_rect_alpha(bubble_x, bubble_y + bubble_h - 1, bubble_w, 1, 0x004E4FEB, 180);
            crate::graphics::fill_rect_alpha(bubble_x, bubble_y, 1, bubble_h, 0x004E4FEB, 180);
            crate::graphics::fill_rect_alpha(bubble_x + bubble_w - 1, bubble_y, 1, bubble_h, 0x004E4FEB, 180);
            
            crate::graphics::draw_string(
                bubble_x.saturating_add(10),
                bubble_y.saturating_add(8),
                display_text,
                0x0000FFFF,
                0x001A1A2E,
            );
        }
    }
}

/// Pointer presses and key presses produced by InjectMouse / InjectKey (the
/// agent's input tools) that the desktop kept away from controls acting with
/// the operator's authority: the terminal window (a kernel shell), the
/// privacy lock, the launcher, the power menu, the dock and window close
/// buttons. Read by the `injected-terminal` self-test.
pub static INJECTED_EVENTS_KEPT_FROM_OPERATOR_CONTROLS: core::sync::atomic::AtomicU64 =
    core::sync::atomic::AtomicU64::new(0);

fn keep_injected_from_operator_control() {
    INJECTED_EVENTS_KEPT_FROM_OPERATOR_CONTROLS.fetch_add(1, core::sync::atomic::Ordering::SeqCst);
}

pub fn handle_mouse_down(mx: u32, my: u32, injected: bool) {
    let (fb_w, fb_h) = fb_dims();
    let layout = desktop::compute_taskbar_layout(fb_w, fb_h);
    let dock_rect = (layout.dock_x, layout.dock_y, layout.dock_w, layout.dock_h);
    let clicked_start = desktop::point_in(mx, my, layout.start_rect) && desktop::point_in(mx, my, dock_rect);
    let clicked_power = desktop::point_in(mx, my, layout.exit_rect) && desktop::point_in(mx, my, dock_rect);

    {
        let mut state = COMPOSITOR.lock();

        if state.session_locked {
            state.pressed = HoverTarget::None;
            return;
        }

        // An injected press never opens, closes or activates the launcher,
        // the power menu or the dock: those launch programs (including the
        // operator's assistant panel and a terminal), end the session or
        // power the machine off. It can still focus, drag and click inside
        // ordinary windows below.
        if injected
            && (state.power_menu_open || state.launcher_open || desktop::point_in(mx, my, dock_rect))
        {
            state.pressed = HoverTarget::None;
            drop(state);
            keep_injected_from_operator_control();
            return;
        }

        if state.power_menu_open && !clicked_power {
            if let Some(idx) = desktop::power_entry_at(mx, my) {
                state.pressed = HoverTarget::PowerEntry(idx);
                state.needs_redraw = true;
                return;
            }
            state.power_menu_open = false;
            state.needs_redraw = true;
        }

        // The launcher takes priority over everything below it while
        // open, except for the Start button itself (clicking Start again
        // should just toggle it via the normal dock handling below, not
        // also fire this "click outside closes it" branch).
        if state.launcher_open && !clicked_start {
            if let Some(idx) = desktop::launcher_entry_at(mx, my) {
                state.pressed = HoverTarget::LauncherEntry(idx);
                state.needs_redraw = true;
                return;
            }
            state.launcher_open = false;
            state.needs_redraw = true;
        }

        if desktop::point_in(mx, my, dock_rect) {
            let target = hit_test_taskbar(mx, my, &state.windows, state.taskbar_offset);
            state.pressed = target;
            state.needs_redraw = true;
            return;
        }
    }

    // Call hit_test to find clicked window id
    let (clicked_win_id, _) = hit_test(mx, my);

    let mut state = COMPOSITOR.lock();
    let mut clicked_idx = None;
    if clicked_win_id != 0 {
        for (i, window) in state.windows.iter().enumerate() {
            if window.id == clicked_win_id {
                clicked_idx = Some(i);
                break;
            }
        }
    }

    if let Some(idx) = clicked_idx {
        // Move to front (make it top-most)
        let w = state.windows.remove(idx);
        let win_id = w.id;
        state.windows.push(w);
        let new_idx = state.windows.len() - 1;
        state.focused_idx = Some(new_idx);
        state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);

        let win = &state.windows[new_idx];
        // Closing a window kills its process; an injected click does not.
        let is_close_btn = win.is_close_btn(mx, my) && !injected;
        if injected && win.is_close_btn(mx, my) {
            keep_injected_from_operator_control();
        }
        let is_maximize_btn = win.is_maximize_btn(mx, my);
        let is_minimize_btn = win.is_minimize_btn(mx, my);

        if is_close_btn {
            let closed = state.windows.pop(); // Since we just pushed it to the end, pop removes it!
            let closed_app = closed.as_ref().and_then(|window| match window.win_type {
                crate::gui::window::WindowType::App(pid) => Some((window.id, pid)),
                _ => None,
            });
            if let Some(window) = closed.as_ref() {
                crate::serial_println!(
                    "[desktop] closed window id={} title={}",
                    window.id,
                    crate::syscall::escape_printable(&window.title)
                );
            }
            state.taskbar_offset = state
                .taskbar_offset
                .min(state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS));
            state.focused_idx = if !state.windows.is_empty() {
                Some(state.windows.len() - 1)
            } else {
                None
            };
            state.pressed = HoverTarget::None;
            state.needs_redraw = true;
            // Scheduler/process reclamation can drop address spaces and lock
            // the compositor again while removing any sibling windows. Do it
            // only after releasing the compositor lock held by this handler.
            drop(state);
            if let Some((window_id, pid)) = closed_app {
                crate::gui::app_window::on_window_closed(window_id);
                let terminated = crate::scheduler::kill(pid);
                crate::gui::app_window::close_for_pid(pid);
                crate::process::reap_dead();
                if terminated {
                    crate::serial_println!("[desktop] terminated app pid={} after window close", pid);
                } else {
                    crate::serial_println!("[desktop] closed stale app windows pid={}", pid);
                }
            }
            return;
        }

        if is_maximize_btn {
            toggle_maximize(&mut state, new_idx);
            state.pressed = HoverTarget::None;
            state.needs_redraw = true;
            return;
        }

        if is_minimize_btn {
            state.windows[new_idx].minimized = true;
            // A minimized window can't hold focus - fall back to whatever
            // else is still visible, most-recently-raised first.
            state.focused_idx = state.windows.iter().rposition(|w| !w.minimized);
            state.pressed = HoverTarget::None;
            state.needs_redraw = true;
            return;
        }

        // Check if clicked title bar for dragging
        let is_title_bar = win.is_title_bar(mx, my);
        let win_x = win.x;
        let win_y = win.y;
        let win_type = win.win_type;

        if is_title_bar {
            // Pull a snapped/maximized window back to its floating size as
            // soon as the user starts dragging its title bar, like Windows.
            let win = &mut state.windows[new_idx];
            let floating_rect = if win.maximized || win.snapped {
                win.restore_rect.take().unwrap_or((win.x, win.y, win.width, win.height))
            } else {
                (win.x, win.y, win.width, win.height)
            };
            if win.maximized || win.snapped {
                let (_, _, floating_w, floating_h) = floating_rect;
                win.x = mx.saturating_sub(floating_w / 2);
                win.y = my.saturating_sub(10);
                win.width = floating_w;
                win.height = floating_h;
                win.maximized = false;
                win.snapped = false;
            }
            state.drag_active = true;
            state.drag_start_mx = mx;
            state.drag_start_my = my;
            state.drag_start_wx = state.windows[new_idx].x;
            state.drag_start_wy = state.windows[new_idx].y;
            state.drag_restore_rect = floating_rect;
        } else if let crate::gui::window::WindowType::App(_) = win_type {
            // A click inside an app window's canvas (not the title bar or
            // close button): forward it as a window-relative mouse-down
            // event so the owning process can react to it.
            let rel_x = mx.saturating_sub(win_x + crate::gui::window::CHROME_SIDE);
            let rel_y = my.saturating_sub(win_y + crate::gui::window::CHROME_TOP);
            crate::gui::app_window::push_input(
                win_id,
                crate::gui::app_window::AppInputEvent { tag: 3, a: 0, b: 1, c: rel_x, d: rel_y, injected },
            );
        }

        let _ = win_id; // suppress unused warning
        state.needs_redraw = true;
    } else {
        // Clicked desktop background
        state.focused_idx = None;
        state.pressed = HoverTarget::None;
    }
}

pub fn handle_mouse_move(mx: u32, my: u32) {
    let mut state = COMPOSITOR.lock();
    if state.session_locked {
        if state.hover != HoverTarget::None {
            state.hover = HoverTarget::None;
            state.needs_redraw = true;
        }
        return;
    }
    let (fb_w, fb_h) = fb_dims();
    let layout = desktop::compute_taskbar_layout(fb_w, fb_h);
    let dock_rect = (layout.dock_x, layout.dock_y, layout.dock_w, layout.dock_h);

    // Update hover state for visual feedback.
    let new_hover = if desktop::point_in(mx, my, dock_rect) {
        hit_test_taskbar(mx, my, &state.windows, state.taskbar_offset)
    } else if state.power_menu_open {
        match desktop::power_entry_at(mx, my) {
            Some(idx) => HoverTarget::PowerEntry(idx),
            None => HoverTarget::None,
        }
    } else if state.launcher_open {
        match desktop::launcher_entry_at(mx, my) {
            Some(idx) => HoverTarget::LauncherEntry(idx),
            None => HoverTarget::None,
        }
    } else if let Some(idx) = state.focused_idx {
        // Check if hovering one of the focused window's title-bar buttons.
        if let Some(win) = state.windows.get(idx) {
            if win.is_close_btn(mx, my) {
                HoverTarget::WindowClose(win.id)
            } else if win.is_maximize_btn(mx, my) {
                HoverTarget::WindowMaximize(win.id)
            } else if win.is_minimize_btn(mx, my) {
                HoverTarget::WindowMinimize(win.id)
            } else {
                HoverTarget::None
            }
        } else {
            HoverTarget::None
        }
    } else {
        HoverTarget::None
    };
    if new_hover != state.hover {
        state.hover = new_hover;
        state.needs_redraw = true;
    }

    if state.drag_active {
        if let Some(idx) = state.focused_idx {
            // Calculate delta
            let dx = mx as i32 - state.drag_start_mx as i32;
            let dy = my as i32 - state.drag_start_my as i32;

            // Update window position
            let start_wx = state.drag_start_wx;
            let start_wy = state.drag_start_wy;
            let win = &mut state.windows[idx];
            win.x = (start_wx as i32 + dx).max(0) as u32;
            win.y = (start_wy as i32 + dy).max(0) as u32;

            state.needs_redraw = true;
        }
    }
}

/// Hit-test the taskbar at `(mx, my)` against the live window list.
/// Returns the button under the cursor, or `HoverTarget::None`. Takes
/// `windows` by reference rather than locking `COMPOSITOR` itself so
/// callers that already hold the lock can pass it straight through
/// without deadlocking this non-reentrant spinlock.
fn hit_test_taskbar(mx: u32, my: u32, windows: &[Window], taskbar_offset: usize) -> HoverTarget {
    let (fb_w, fb_h) = fb_dims();
    let layout = desktop::compute_taskbar_layout(fb_w, fb_h);

    if desktop::point_in(mx, my, layout.start_rect) {
        return HoverTarget::StartButton;
    }
    if desktop::point_in(mx, my, layout.exit_rect) {
        return HoverTarget::ExitButton;
    }
    let taskbar_offset = taskbar_offset.min(windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS));
    if taskbar_offset > 0 && desktop::point_in(mx, my, layout.previous_rect) {
        return HoverTarget::TaskbarPrevious;
    }
    if taskbar_offset + desktop::MAX_TASKBAR_SLOTS < windows.len()
        && desktop::point_in(mx, my, layout.next_rect)
    {
        return HoverTarget::TaskbarNext;
    }
    for (slot, rect) in layout.window_rects.iter().enumerate() {
        let Some(window) = windows.get(taskbar_offset + slot) else { break };
        if desktop::point_in(mx, my, *rect) {
            return HoverTarget::TaskbarWindow(window.id);
        }
    }
    HoverTarget::None
}

pub fn handle_mouse_up(mx: u32, my: u32, injected: bool) {
    let mut state = COMPOSITOR.lock();

    if state.session_locked {
        state.pressed = HoverTarget::None;
        state.drag_active = false;
        return;
    }

    // A dock, launcher or power entry fires on release. A physical press
    // followed by an injected release must not fire it either.
    if injected && state.pressed != HoverTarget::None {
        state.pressed = HoverTarget::None;
        state.needs_redraw = true;
        drop(state);
        keep_injected_from_operator_control();
        return;
    }

    // If we were pressing a taskbar/launcher button, fire its action
    // when the mouse is released over it. This is how every desktop
    // dock (and every menu) works.
    if state.pressed != HoverTarget::None {
        let released_on = if state.power_menu_open {
            match desktop::power_entry_at(mx, my) {
                Some(idx) => HoverTarget::PowerEntry(idx),
                None => HoverTarget::None,
            }
        } else if state.launcher_open {
            match desktop::launcher_entry_at(mx, my) {
                Some(idx) => HoverTarget::LauncherEntry(idx),
                None => HoverTarget::None,
            }
        } else {
            hit_test_taskbar(mx, my, &state.windows, state.taskbar_offset)
        };
        let pressed = state.pressed;
        state.pressed = HoverTarget::None;

        if pressed == released_on {
            match pressed {
                HoverTarget::StartButton => {
                    state.launcher_open = !state.launcher_open;
                    state.power_menu_open = false;
                    state.needs_redraw = true;
                    return;
                }
                HoverTarget::ExitButton => {
                    state.power_menu_open = !state.power_menu_open;
                    state.launcher_open = false;
                    state.needs_redraw = true;
                    return;
                }
                HoverTarget::TaskbarWindow(id) => {
                    if let Some(idx) = state.windows.iter().position(|w| w.id == id) {
                        let title = state.windows[idx].title.clone();
                        let was_focused = state.focused_idx == Some(idx);
                        let was_minimized = state.windows[idx].minimized;
                        let action;
                        if was_minimized {
                            // Restore and raise.
                            state.windows[idx].minimized = false;
                            let w = state.windows.remove(idx);
                            state.windows.push(w);
                            state.focused_idx = Some(state.windows.len() - 1);
                            state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
                            action = "restored";
                        } else if was_focused {
                            // Clicking the already-active window's taskbar
                            // entry minimizes it, same as every real
                            // taskbar.
                            state.windows[idx].minimized = true;
                            state.focused_idx = state.windows.iter().rposition(|w| !w.minimized);
                            action = "minimized";
                        } else {
                            let w = state.windows.remove(idx);
                            state.windows.push(w);
                            state.focused_idx = Some(state.windows.len() - 1);
                            state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
                            action = "raised";
                        }
                        crate::serial_println!(
                            "[desktop] taskbar window id={} title={} action={}",
                            id,
                            crate::syscall::escape_printable(&title),
                            action
                        );
                    }
                    state.needs_redraw = true;
                    return;
                }
                HoverTarget::TaskbarPrevious => {
                    let max_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
                    state.taskbar_offset = state.taskbar_offset.min(max_offset).saturating_sub(1);
                    crate::serial_println!("[desktop] taskbar page offset={}", state.taskbar_offset);
                    state.needs_redraw = true;
                    return;
                }
                HoverTarget::TaskbarNext => {
                    let max_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
                    state.taskbar_offset = state.taskbar_offset.saturating_add(1).min(max_offset);
                    crate::serial_println!("[desktop] taskbar page offset={}", state.taskbar_offset);
                    state.needs_redraw = true;
                    return;
                }
                HoverTarget::LauncherEntry(idx) => {
                    state.launcher_open = false;
                    drop(state);
                    match idx {
                        0 => spawn_terminal(),
                        1 => spawn_sys_mon(),
                        // Reached only from a physical pointer (injected
                        // releases never fire launcher entries, see
                        // `handle_mouse_up`), so this panel is the operator's.
                        2 => {
                            if let Some(pid) = launch_installed_app("heliox-assistant-panel") {
                                crate::ipc::mark_operator_panel(pid);
                            }
                        }
                        3 => { launch_installed_app("text-editor"); }
                        4 => { launch_installed_app("calculator"); }
                        5 => { launch_installed_app("file-manager"); }
                        6 => { launch_installed_app("settings"); }
                        7 => { launch_installed_app("browser"); }
                        8 => { launch_installed_app("app-store"); }
                        9 => { launch_installed_app("notification-center"); }
                        10 => { launch_installed_app("task-manager"); }
                        _ => {}
                    }
                    return;
                }
                HoverTarget::PowerEntry(idx) => {
                    state.power_menu_open = false;
                    match idx {
                        0 => {
                            LOCK_SCREEN_RENDERED.store(false, core::sync::atomic::Ordering::SeqCst);
                            state.session_locked = true;
                            state.hover = HoverTarget::None;
                            state.needs_redraw = true;
                            crate::serial_println!("[desktop] privacy lock engaged; no password configured");
                        }
                        1 => {
                            state.session_locked = false;
                            crate::serial_println!("[desktop] session signed out to shell");
                            drop(state);
                            crate::gui::exit_desktop();
                        }
                        2 => {
                            drop(state);
                            crate::acpi::reboot();
                        }
                        3 => {
                            drop(state);
                            crate::acpi::shutdown();
                        }
                        _ => {
                            state.needs_redraw = true;
                        }
                    }
                    return;
                }
                _ => {}
            }
        }
        state.needs_redraw = true;
    }

    if state.drag_active {
        if let Some(idx) = state.focused_idx {
            let (fb_w, _) = fb_dims();
            const EDGE_THRESHOLD: u32 = 16;
            let placement = if my <= EDGE_THRESHOLD {
                Some(EdgePlacement::Maximized)
            } else if mx <= EDGE_THRESHOLD {
                Some(EdgePlacement::Left)
            } else if mx >= fb_w.saturating_sub(EDGE_THRESHOLD + 1) {
                Some(EdgePlacement::Right)
            } else {
                None
            };
            if let Some(placement) = placement {
                apply_edge_placement(&mut state, idx, placement);
            } else if let Some(win) = state.windows.get_mut(idx) {
                win.restore_rect = None;
                win.maximized = false;
                win.snapped = false;
            }
            state.needs_redraw = true;
        }
    }
    state.drag_active = false;
}

pub fn handle_key_press(ascii: u8, injected: bool) {
    let mut state = COMPOSITOR.lock();

    if state.session_locked {
        if injected {
            // Only the operator's own Enter ends the privacy lock.
            drop(state);
            keep_injected_from_operator_control();
            return;
        }
        if ascii == b'\n' {
            state.session_locked = false;
            LOCK_SCREEN_RENDERED.store(false, core::sync::atomic::Ordering::SeqCst);
            state.needs_redraw = true;
            crate::serial_println!("[desktop] privacy lock resumed");
        }
        return;
    }

    if ascii == crate::input::KEY_ALT_TAB {
        if state.windows.len() > 1 {
            let current = state.focused_idx.unwrap_or(state.windows.len() - 1);
            let target = if current == 0 { state.windows.len() - 1 } else { current - 1 };
            let from_id = state.windows.get(current).map(|window| window.id).unwrap_or(0);
            let mut window = state.windows.remove(target);
            window.minimized = false;
            let to_id = window.id;
            let to_title = window.title.clone();
            state.windows.push(window);
            state.focused_idx = Some(state.windows.len() - 1);
            state.taskbar_offset = state.windows.len().saturating_sub(desktop::MAX_TASKBAR_SLOTS);
            state.launcher_open = false;
            state.power_menu_open = false;
            state.needs_redraw = true;
            crate::serial_println!(
                "[desktop] alt-tab from={} to={} title={}",
                from_id,
                to_id,
                crate::syscall::escape_printable(&to_title)
            );
        }
        return;
    }

    let focused_idx = state.focused_idx;

    if let Some(idx) = focused_idx {
        if idx < state.windows.len() {
            let win_type = state.windows[idx].win_type;
            
            if win_type == crate::gui::window::WindowType::Terminal {
                // The terminal window is a kernel shell running with the
                // session's authority (root by default). Injected keys are
                // kept out of it entirely: not only Enter, but also the text
                // the operator's next Enter would submit (fi1 K1).
                if injected {
                    drop(state);
                    keep_injected_from_operator_control();
                    return;
                }
                let win = &mut state.windows[idx];
                match ascii {
                    b'\n' => {
                        let command_trimmed = {
                            let content_str = core::str::from_utf8(&win.content).unwrap_or("");
                            let command = if let Some(last_prompt_idx) = content_str.rfind("FerrumOS:~$ ") {
                                &content_str[last_prompt_idx + 12..]
                            } else {
                                content_str
                            };
                            alloc::string::String::from(command.trim())
                        };

                        win.content.push(b'\n');

                        if command_trimmed == "exit" {
                            drop(state);
                            crate::gui::exit_desktop();
                            return;
                        }

                        if command_trimmed == "clear" {
                            win.content.clear();
                            win.content.extend_from_slice(b"FerrumOS:~$ ");
                            state.needs_redraw = true;
                            return;
                        }

                        if !command_trimmed.is_empty() {
                            drop(state);
                            *crate::gui::TERMINAL_REDIRECT.lock() = true;
                            crate::shell::commands::execute(&command_trimmed);
                            *crate::gui::TERMINAL_REDIRECT.lock() = false;
                            state = COMPOSITOR.lock();
                        }

                        if let Some(w) = state.windows.iter_mut().find(|w| w.win_type == crate::gui::window::WindowType::Terminal) {
                            if w.content.last() == Some(&b'\n') {
                                w.content.extend_from_slice(b"FerrumOS:~$ ");
                            } else {
                                w.content.extend_from_slice(b"\nFerrumOS:~$ ");
                            }
                        }
                        state.needs_redraw = true;
                    }
                    0x08 => {
                        if win.content.len() >= 12 {
                            let len = win.content.len();
                            let suffix = &win.content[len - 12..];
                            if suffix == b"FerrumOS:~$ " {
                                return;
                            }
                        }
                        if !win.content.is_empty() {
                            win.content.pop();
                            state.needs_redraw = true;
                        }
                    }
                    0x1B => {
                        let content_str = core::str::from_utf8(&win.content).unwrap_or("");
                        if let Some(last_prompt_idx) = content_str.rfind("FerrumOS:~$ ") {
                            win.content.truncate(last_prompt_idx + 12);
                            state.needs_redraw = true;
                        }
                    }
                    _ => {
                        if ascii.is_ascii_graphic() || ascii == b' ' {
                            win.content.push(ascii);
                            state.needs_redraw = true;
                        }
                    }
                }
            } else if let crate::gui::window::WindowType::App(_) = win_type {
                let window_id = state.windows[idx].id;
                crate::gui::app_window::push_input(
                    window_id,
                    crate::gui::app_window::AppInputEvent { tag: 0, a: ascii as u32, b: 0, c: 0, d: 0, injected },
                );
            }
        }
    }
}
