---
description: L3 deep self-review — read quality flags + logs, fix root-cause bugs, test, restart, commit (no push), DM owner
---
You are doing an L3 deep self-review-and-fix pass on the LIVE Zalo bot in this repo (`bot.mjs` under PM2 `zalo-bot`). Work autonomously but conservatively. This complements the L1/L2 auditor (`quality-review.mjs` + `guardrails.md`), which can only adjust prompt-level behavior — your job is the root-cause CODE/logic fixes L1/L2 cannot reach.

STEPS
1. Read the evidence:
   - `quality-candidates.md` — bot replies the auditor flagged (ngáo/bịa, mất ngữ cảnh, sai xưng hô, lạc đề, lộ markdown).
   - `guardrails.md` — rules already auto-added (so you don't duplicate prompt-level fixes).
   - `pm2 logs zalo-bot --nostream --lines 150` — runtime errors/warnings.
   - If useful, read recent rows of the SQLite `messages` table (read-only) to see the real conversations around a flag.
2. Diagnose ROOT CAUSES that guardrails cannot fix — real code/logic bugs or missing wiring (e.g. data not injected into the reply context, wrong gating, a parsing/dedup bug, a quote/image not read). Pick the 1–3 highest-impact, clearly-correct fixes. Skip anything uncertain.
3. Make MINIMAL edits (bot.mjs / bot-lib.mjs / db.mjs / review scripts). Match surrounding style. Add a focused test to `bot.test.mjs` when it's a pure function.
4. VERIFY: `node --check` each changed file and run `node --test bot.test.mjs`. If anything fails, revert that change and move on.
5. ONLY IF all checks pass: `pm2 restart zalo-bot --update-env && pm2 save`, then confirm the log shows "Listener đã kết nối".
6. COMMIT locally, do NOT push: `git add` only the code files you changed — NEVER `config.toml`, `.env`, `credentials.json`, or any gitignored runtime/data file. Commit message ends with: `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.
7. WRITE `l3-report.txt` (Vietnamese, plain text, NO markdown — Zalo renders none): what you found, what you fixed, what you deferred and why, and the test result. bot.mjs auto-DMs this file to the owner.
8. If you find nothing safe to fix, make no changes and write `l3-report.txt` saying so.

HARD RULES (non-negotiable)
- Never send a live Zalo message, never push to git, never delete data, never enable systemd, never change credentials.
- Never touch `config.toml`, `.env`, `credentials.json`, or disable the guardrails/safety logic.
- If a fix is risky, large, or unclear, DO NOT apply it — describe it in `l3-report.txt` for the owner to approve next time.
- Report honestly: if tests failed or you skipped something, say so. Do not claim a fix you did not verify.
