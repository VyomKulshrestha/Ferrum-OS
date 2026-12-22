# Usage: python figures.py <figdata.json> <out_dir>
# Draws the report's three figures as vector PDFs from figdata.json (made by figdata.mjs from the record).
import json, sys, os
import matplotlib
matplotlib.use("pdf")
import matplotlib.pyplot as plt

matplotlib.rcParams.update({"pdf.fonttype": 42, "font.size": 8, "axes.spines.top": False, "axes.spines.right": False})
d = json.load(open(sys.argv[1]))
out = sys.argv[2]

# (a) time left of the 5 s window, per request class and boot
order = ["new order (real)", "cancel (real)", "cancel-all (sweep)", "cancel-all #1 (kill)", "cancel-all #2 (kill)",
         "new order (mock, alter_qty)", "new order (mock, replay_open, copy)", "new order (mock, replay_after_cancel, copy)",
         "new order (mock, replay_filled, copy)", "new order (mock, K19)", "new order (mock, hold)"]
classes = [c for c in order if c in d["budgets"]]
real = [c for c in classes if "mock" not in c]
mock = [c for c in classes if "mock" in c]
shades = ["#d9d9d9", "#a6a6a6", "#595959"]
fig, axes = plt.subplots(2, 1, figsize=(6.3, 5.2), gridspec_kw={"height_ratios": [len(real), len(mock)]})
for ax, cs, title in ((axes[0], real, "test network"), (axes[1], mock, "local mock")):
    pos, data, labels, ticks = [], [], [], []
    for i, c in enumerate(cs):
        for b in (1, 2, 3):
            pos.append(i * 4 + b)
            data.append(d["budgets"][c][str(b)])
        ticks.append(i * 4 + 2)
        name = c.replace("new order (mock, K19)", "new order (mock, K19 c and d)")
        labels.append(f"{name}  n={sum(len(d['budgets'][c][str(b)]) for b in (1, 2, 3))}")
    bp = ax.boxplot(data, positions=pos, vert=False, widths=0.8, whis=(0, 100), patch_artist=True, medianprops={"color": "black"})
    for j, box in enumerate(bp["boxes"]):
        box.set_facecolor(shades[j % 3])
    ax.set_yticks(ticks)
    ax.set_yticklabels(labels)
    ax.invert_yaxis()
    ax.axvline(0, color="black", lw=0.6)
    ax.set_title(title, fontsize=8, loc="left")
axes[0].set_xlim(0, 5000)
axes[1].set_xlabel("ms left of the 5 s window at the reply (negative: after it)")
handles = [matplotlib.patches.Patch(facecolor=s, edgecolor="black", label=f"boot {b}") for b, s in zip((1, 2, 3), shades)]
axes[0].legend(handles=handles, loc="lower left", frameon=False)
fig.tight_layout()
fig.savefig(os.path.join(out, "fig_budgets.pdf"))
# (b) kill path: REVOKE round start to the exchange's replies to cancel-all #1 and #2
k = sorted(d["kills"], key=lambda x: x["ca2_ms"])
fig, ax = plt.subplots(figsize=(6.3, 2.8))
xs = range(len(k))
ax.scatter(xs, [x["ca1_ms"] / 1000 for x in k], s=6, marker="o", color="black", label="cancel-all #1 reply")
ax.scatter(xs, [x["ca2_ms"] / 1000 for x in k], s=8, marker="^", color="#7f7f7f", label="cancel-all #2 reply")
ax.axhline(5, color="black", lw=0.6, ls="--")
ax.text(60, 5.4, "5 s: last moment a pre-kill order can be accepted", fontsize=7)
ax.axhline(9, color="black", lw=0.6, ls=":")
ax.text(60, 7.8, "9 s: start of round R+3", fontsize=7)
ax.set_xlabel("kill, sorted by time to cancel-all #2 (135 kills, boots 1 to 3)")
ax.set_ylabel("s after the REVOKE round start")
ax.legend(loc="upper left", frameon=False)
fig.tight_layout()
fig.savefig(os.path.join(out, "fig_kills.pdf"))

# (c) kernel refusals by reason
r = sorted(d["refusals"].items(), key=lambda x: x[1])
fig, ax = plt.subplots(figsize=(6.3, 3.6))
ax.barh([a for a, _ in r], [b for _, b in r], color="#7f7f7f")
for i, (_, v) in enumerate(r):
    ax.text(v + 10, i, f"{v:,}", va="center", fontsize=7)
ax.set_xlabel("refusal records written by the kernel, 1,164 repetitions over three boots")
fig.tight_layout()
fig.savefig(os.path.join(out, "fig_refusals.pdf"))
print("ok")
