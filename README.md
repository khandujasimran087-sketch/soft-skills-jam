# Soft Skills Live

A playful, real-time companion website for live online soft-skills sessions.
**Google Meet handles audio and video.** This site handles the activities:
volunteering, nominations, speaking queues, timers, fair participation
tracking, and a Presentation Screen you share in Meet.

Four activities run in order: **Icebreakers → Story Chain → 60-Second Challenge → Final Round**.

## Run it locally

Requires **Node.js 22.13 or newer**. Nothing to install: there are no npm dependencies.

```bash
npm start
```

Open <http://localhost:3000>. Data is stored in `data/softskills.db` (SQLite).
Options: `PORT=8080 npm start`, `DB_FILE=/path/to/file.db npm start`.

Run the tests (the browser test needs Playwright + Chromium installed):

```bash
npm test
```

## Running a session

1. **Create a session** on the start page. You land on your **host dashboard**.
   Its address (with the private key) is saved in this browser. Bookmark it if
   you want to open the dashboard on another device.
2. **Start Google Meet** as usual. This site does not create or control Meet.
3. Click **🔗 Invite students** and paste it into the **Meet chat**. Students open it
   on their phone or in another tab and enter their name. No account is needed.
4. Click **🖥️ Presentation Screen**. It opens in a new tab. In Meet choose
   *Present now → A tab* (or *A window*) and pick that tab. Press **⛶ Full screen** on it.
5. Optional: **⋯ More → 🤝 Co-host** creates a private link for a helper. Send it to them
   privately (not in the Meet chat). They run nominations, the queue, the timer and
   Done/Skip from their own device. Tick *“can end activities”* to let them advance.
6. Click **Start Icebreakers →** and run the session from the dashboard.
7. At the end, **⋯ More → ⬇ Export** downloads a CSV (or JSON) of everyone’s participation.

## The dashboard at a glance

Every page has a coloured strip at the top that says which view you’re in:
**orange = Host view**, **blue = Co-host view**, **green = Participant view**.
The Presentation Screen has no strip because it’s shared with the class.

From top to bottom, the host and co-host dashboard shows:

1. **Header**: session name, code, live status, who’s joined/online/spoken,
   **Invite students**, **Presentation Screen**, and **⋯ More** (co-host, message on screen, export, end).
2. **Progress steps**: Welcome → Icebreakers → Story Chain → 60-Second Challenge → Final Round → Wrap-up.
3. **What to do now**: one sentence telling you the next step, with its button.
4. **Tabs**:
   - **Run**: the stage, the speaker, the timer, volunteers or nominations, and the queue.
   - **People**: everyone’s history. Here you can mark someone absent, give them a new link, rename or remove them.
   - **Groups**: the Group A and Group B nominators.
   - **Scores** (host only): judging and winners.
   - **Setup**: prompts, targets and topics.
   - **Log**: every action, who did it, and the fairness check.

**Changing the Icebreaker prompt:** click the prompt numbers (1, 2, 3…) under the
prompt on the Run tab. The Presentation Screen follows. The Presentation Screen
itself has no buttons on purpose, because the class sees it.

**60-Second Challenge, step by step:** call the speaker → give a topic (random or
chosen) → **prep time** (60 s by default; 90 s is one click away; change the default or
turn it off in the activity settings) → when prep ends the guide asks **“Are you ready?”**
(the speaker can also tap **✋ I’m ready** on their phone) → **Ready! Start 60s** starts the
speaking timer. Nothing starts by itself; at zero you decide Done, Skip or extra time.

**A student changed phones or cleared their browser:** People → click their name →
**🔑 New link**, then send them that link privately.

## Roles

| | Host | Co-host | Participant | Presentation |
|---|---|---|---|---|
| Run queue, timer, Done/Skip, undo | ✅ | ✅ | ❌ | read-only |
| Approve/reject nominations, accept volunteers | ✅ | ✅ | ❌ | sees approved only |
| Mark absent/unavailable | ✅ | ✅ | ❌ | ❌ |
| Advance activities | ✅ | if host allows | ❌ | ❌ |
| Settings, prompts, targets, topics, groups | ✅ | ❌ | ❌ | ❌ |
| Judging, winners, export, co-host access | ✅ | ❌ | ❌ | ❌ |
| Let someone speak again (fairness override) | ✅ | ❌ | ❌ | ❌ |
| Volunteer / nominate (if eligible) | — | — | ✅ | ❌ |

Permissions are enforced **on the server** for every request, not just by hiding buttons.

## Participation rules (enforced server-side)

- Someone has **participated only when the host or co-host marks their turn Done**.
  Volunteering, being picked, nominated, approved, queued or skipped never counts.
- Anyone marked Done in any activity can’t be queued or nominated again in later
  activities. The host can override this with an explicit, logged action.
- Groups A (up to 10) and B (up to 5) are drawn at random **only from actual
  Icebreaker speakers** when Icebreakers end. The host reviews, edits and confirms them,
  and they stay fixed unless the host unlocks them.
- Only Group A nominates for Story Chain; only Group B for the 60-Second Challenge.
  Each nominator gets a host-configurable number of nominations.
- Duplicate nominations (same nominee twice in an activity) are blocked by a unique
  database index, so concurrent requests can’t create duplicates. Eligibility is checked
  when a nomination is submitted **and again** when it’s approved and queued.
- The Final Round automatically lists everyone present who hasn’t actually spoken.
- Done/Skip can be undone; every important action is written to the activity log.
- Changing a target never rewrites past records. Late arrivals can join at any time.

## How it works

- **Backend:** a single Node.js server (`server.js`) with no dependencies.
  - `server/db.js`: SQLite schema (sessions, participants, activities, volunteers,
    nominations, turns, topics, scores, winners, audit log) with unique indexes
    guarding duplicates.
  - `server/logic.js`: eligibility rules and the role-specific views (staff,
    participant, public/presentation).
  - `server/actions.js`: every state change, its permission list, and validation.
    Each action runs in a database transaction.
- **Real-time:** Server-Sent Events. After every change the server pushes a fresh,
  role-filtered snapshot to every connected screen. A reconnecting screen gets a full
  snapshot, so refreshes and network drops lose nothing. A connection badge
  shows *Live / Reconnecting…*.
- **Timer:** server-authoritative. The server stores the start time, remaining time and
  state. Each screen calculates what to display using the server’s clock, so host, co-host
  and presentation always agree, even after a refresh.
- **Identity:** random secret tokens (host, co-host, each participant), stored only as
  SHA-256 hashes. The Presentation Screen needs no token and receives only public data.

## Deploying for real use

- Run behind HTTPS (e.g. a reverse proxy such as Caddy/nginx, or a platform like
  Render/Railway/Fly.io) on a host with a **persistent disk** for the SQLite file.
- Run a **single instance**: real-time fan-out happens in memory. To scale out
  horizontally you’d need a shared pub/sub (or move to Supabase/Postgres).
- If you sit behind a proxy, all requests may appear to come from one IP. The
  built-in rate limits are generous for that reason.
- Back up `data/softskills.db` (it’s a normal SQLite file).

## Project layout

```
server.js            HTTP server, routing, SSE, export
server/db.js         schema + transactions
server/logic.js      rules + views
server/actions.js    all actions + permissions
server/defaults.js   prompts, 40 topics, default targets
public/              start page, host/co-host dashboard, participant page, presentation
tests/api.test.js    API acceptance tests (real server + DB)
tests/e2e.test.js    multi-browser UI test (Playwright)
tests/loopholes.test.js  abuse / edge-case tests (impersonation, spam, removed users…)
tests/video/         records the narrated explainer video (needs ffmpeg; voice via tts.py + Kokoro, offline)
docs/explainer-full.mp4  the explainer video
```
