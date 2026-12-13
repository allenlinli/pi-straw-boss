# Straw Boss GUI overhaul

Status: proposal for design review, based on `a8b68aa0`.
[Taiwanese Traditional Chinese](2026-12-13-gui-overhaul.zh-TW.md)

## 1. Scope and approval

Home, the net map at `/<token>/`, must show whether this computer uses Straw Link, what activity it can report, and where to open Teams, even when nobody else is online.
The overhaul fixes broken browser paths and makes the existing controls easier to find and use on desktop and phone.
Every operation must still work in pi without the browser.
The [command center](2026-12-09-command-center.md) and [load allocation](2026-12-09-load-allocation.md) are separate work.

The requirements below specify behavior, not the visual design.
Before UI coding, the designer prepares the frames in §8 and the coordinator opens them with `show_doc` for the boss's approval.
Approval of the frames does not change who can read data, who can act, or which events send reminders.

## 2. Findings at the baseline

The audit read source at `a8b68aa0`; it did not run the browser.
The first column identifies the finding, the second states what the code does, and the third gives the proposed disposition.

| Finding | Baseline evidence | Disposition |
| --- | --- | --- |
| G1. Head tower reload | `gui/router.ts` emits `head`; `src/gui.ts` serves the shell for `w` and `settings`, not `head`. A direct request falls through to asset lookup. | Fix the route (§6). |
| G2. Teams on paired devices | `gui/link.ts` renders administration controls and `gui/linkbar.ts` offers Review. `src/control.ts` refuses those writes with `local_only`. | Keep Teams readable and remove controls the server already refuses (§4). |
| G3. Holder unavailable | `src/link/service.ts` uses `no_holder` for not set up, waiting for the holder, and policy refusal. `gui/link.ts` treats all three as setup; both catalogs still name a pi session as the holder. | Distinguish the cases and name the primary sb server as the holder (§3). |
| G4. Project picker | `gui/picker.ts` reports the initial folder to `gui/link.ts` as a selection; both forms start at home. `src/link/routing.ts` refuses home. The guide says the picker opens at an open base's folder. | Require an explicit valid choice and correct the guide. Keep the existing picker boundary (§6). |
| G5. Standard reminders and tab count | `gui/pagecore.ts` and `gui/alerts.ts` omit Link confirms, open forwarded dialogs, and join requests from those channels. `gui/linkbar.ts` lists them and can chime. | Document the channel split; retain the current policy (§5). |
| G6. Zen notice coverage | `gui/cardalerts.ts` takes Link confirms and supported open dialogs. Fork, roster mismatch, unreachable relay, inbox, held, served, and unattended-unit notices appear in the Standard Link list, not as Zen cards. | Keep these notices out of the Zen queue and retain a way to reach the Standard list (§5). |
| G7. Pool block display | `src/pool/view.ts` supplies `until` and `after`. `gui/pool.ts` ignores both, so even a time-blocked open row just says Open. | Show the existing fields; specify any richer projection separately (§7). |
| G8. Persistent Home entry | `src/server/guihost.ts` omits `net.link` unless there are allies, alerts, or confirms. `gui/linkbar.ts` hides the notice button at zero. Absence proves neither setup state nor usage. | Add a standing Home summary and Teams link (§3). |
| G9. Delegate | `src/link/holdview.ts` supplies `LinkView.delegate`; `/boss link status` reads it and the tile does not. | Propose a detail for an already authorized view; defer pending scope confirmation (§4, §9). |
| G10. Relay outage duration | `gui/link.ts` substitutes `2` for every outage. `src/link/holdview.ts` reports measured minutes in `unreachable` notices. | Use the matching team's reported duration, or omit the duration (§3). |
| G11. Server and holder details | The existing local Server view draws state, version, uptime, and last error from `src/server/main.ts`. Its status payload also has PID, mode, desk, and log path; holder status is on the separate CLI status route. | Defer extra diagnostics; do not use CLI status to fill a browser gap (§4, §9). |
| G12. Alias and secret step | `src/net.ts` defines `Unit.alias` and `WaitPressView.secretAsked`. No production GUI reader uses them directly; the wait-card UI already uses the press action, and demo fixtures carry `secretAsked`. | Keep the current unit labels and secret flow. Evaluate an alias and a secret-step indicator separately (§4, §9). |
| G13. Teams on unattended hosts | `gui/link.ts` also draws administration forms on the unattended host's own page. `src/link/service.ts` refuses team writes after the attended check; `link/enable` is a separate control path. | Use the host policy for presentation; leave both server paths unchanged (§4). |

Hold, release and end-hold commands, `operate` status/off/on, pool posting, the board log, doctor, owner lookup, park, and reload have terminal paths.
Their absence as browser controls is not a defect in this overhaul.

## 3. Home and Teams status

Home has one persistent Straw Link region separate from the header's activity-dependent notice button.
The region gives a usage state, an activity line, and a real link to `/<token>/settings/teams`.
On a wide screen it sits with the map's top-level navigation; on a narrow screen it fits as a compact row before the map, without opening a drawer.
The region works even if the map has no workspaces and never adds a placeholder ally to the map.

| State | Home requirement |
| --- | --- |
| Not set up | Show that Straw Link is not set up; show no inferred counts. Teams offers Set up on the local page when the server explicitly reports this state, without adding an attended-only check to the existing `link/enable` path. |
| Starting or waiting for the holder | Show the holder wait and distinguish it from setup. No Set up button. |
| Policy refused | Show a refusal and, where already authorized, the server's reason. No Set up button. |
| Running, no teams | Say that Straw Link is running and has no teams. Show zero activity only if the reading confirms it. |
| Running, teams but no online teammates or pending activity | Keep the usage state and Teams entry visible. Report the verified empty category, such as No teammates online or No pending Link activity. |
| Running, activity present | Show online/known teammates and pending decisions or other notices when those facts are available. Use the existing notice and ally views for details, and count distinct devices and requests. |
| Relay unreachable | Keep the reported setup or team state. Name the affected team when the existing view allows it; show reported outage minutes for that team or use a message without a duration. |
| Browser disconnected | Show that this page is offline; mark any retained figures as last known or stale and do not present actions as currently usable. |
| Unknown or unsupported | Keep the Teams entry; use Unknown until a reading arrives and Unavailable when the server explicitly lacks Link, as in a secondary slot. An old or failing reader is not evidence that Link is off. |

Keep holder state, page connectivity, and each team's relay status separate.
An active holder with no peers is healthy as far as that reading goes; a stopped team, a stale snapshot, and a disconnected browser establish different facts.
Use `link/state` and the existing `LinkSummary` for facts they can establish, with the primary holder and effective policy as the sources of any missing classification.
If the present reply cannot distinguish cases, propose typed reasons and the minimum status projection on the existing authorized path; do not parse English refusal text or derive status from an absent `net.link`.
Use the existing read cadence or cached reading, with its freshness recorded; do not wake a holder, run the CLI, or add a per-page fast poll to fill Home.
Load the full roster and form data only in the Teams section as today; Home consumes a summary, not a preloaded administration panel.
The Teams page uses the same classification, and its setup help names the primary sb server.

Home shows only facts from the authorized browser view: no invite text, join words, private arguments, paths, or raw policy diagnostics in the compact region.
`LinkSummary` can repeat a device by team or workspace and can describe a confirm both as a notice and in `confirms`; count by device identity and decision identity, not by row.
A join request on a paired page is a notice to review on the host, not a decision the paired page can make.

## 4. Visibility and actions

The browser's controls reflect the server's verdict; the browser does not make the authorization decision.
Keep current cookie, token, origin, CSRF, holder, team, role, trust, digest, and operate checks and the existing refusal paths.
The Home entry is navigation and never triggers setup, an approval, or a write.

| Context | Keep visible and usable | Leave out of the presentation |
| --- | --- | --- |
| Attended local page | Current Teams status, roster, invite and join flows, and authorized role, trust, rotation, and leave controls. Existing Link confirms, forwarded dialogs, and unit-stop controls keep their checks. | Any control the current team, role, or state cannot use. |
| Paired Tailscale or Wi-Fi page | Teams status, roster and existing notices in read-only form; show Review on the host computer as an explanation, not a write control. Keep the existing `state`, `confirm-answer`, `dialog-answer`, and `unit-stop` allowlist, subject to the same server checks. | Set up, Teams write forms, credential reveal and prefill handling, Phone & devices, Server, local `run-dialogs`, and Zen pairing cards. No automatic `prefill-clear` or picker requests for unmounted forms. |
| Desk window | The host page's existing permissions, including the local Server section. | Phone & devices; the desk flag changes presentation, not server permissions. |
| Unattended or policy-refused host page | The authorized view and a reason when available; for a working unattended host, say that teams and trust come from its infrastructure policy. | Team administration forms the policy already refuses, and Set up in refused or unavailable states. Do not change the separate enable route. |
| Straw Link peer, remote turn, or operate slice | Existing per-team views, answers and unit controls where already permitted, including existing operated-unit views and the controller's ability to use them on a paired browser where allowed. | No new team, browser, or management access; do not export the host's GUI board, pool, capacity, yards, asks, or auto data. Never put allies' boards, capacity, or holds into the GUI. |

Local settings routes `server/*`, `remote/*`, and `lan/*` remain local-only; paired `link/state` still strips `prefill.text`.
The pool and board describe the host computer; paired browsers keep their existing access to that host's view and actions, which is a different boundary from a Straw Link peer or an operate slice.
The host's existing hold and capacity display stays as it is, including labels for its counterparties; it does not read another device's board.
No new controls for hold/release/end-hold, `operate`/off/on, or tracker writes.
No credential, secret value, or extra secret action may appear in the GUI as a result of showing a state.

If approved, an already authorized Teams detail may show the configured delegate as a read-only label and current level/approval status.
Additional local Server diagnostics belong under Server, with any holder health projected separately from existing server health; raw CLI notices and log paths are out of scope.
Keep G12 unchanged unless a separate proposal specifies which existing view may show the alias or the fact that the first secret step was requested; neither implies a new action or a wider projection.

## 5. Standard, Zen, and reminders

Standard, Geek, Raven Keep, and Storybook keep the Home entry and the existing Link notice list with its counts, confirm actions and forwarded-dialog panels.
On narrow screens the notice list and Teams details fit without page-level horizontal scrolling; long labels and notice text wrap without hiding a decision control.
Zen has no map: provide a quiet Straw Link entry in the existing menu or palette, with the latest authorized usage label when available, leading to Teams or to the Standard list by explicit choice.
Visiting Teams suspends Zen as Settings does today and returning restores it; no informational notice replaces the current card, companion, or terminal.

Preserve the current reminder policy:

- In the Standard family, Link confirms, open forwarded dialogs, and join requests stay in the Link list and may use the existing chime for new items when sound effects are enabled.
  They add no desktop notification or tab-icon count; the existing unit, trust, and wait badge still works.
- In Zen, supported Link confirms and open forwarded dialogs keep their existing cards and reminders; join requests stay in Standard.
  A hidden or unfocused Zen page can notify once per eligible card while listed, with reminders enabled and browser permission granted.
  Fork, mismatch, relay outage, inbox, held, served, and unattended-unit notices stay in the Standard list and do not create Zen cards, sounds, tab counts, or notifications.
- Home status, empty-state changes, reconnects, and stale-to-live transitions introduce no reminder source.
  Repainting the summary must not trigger a chime or another notification for an item that remained listed.

Update the browser and Zen guide to name the channels instead of implying they share one queue.
Keep per-browser preferences and defaults, the answers and their digests, and the existing behavior when an item is answered elsewhere, expires, or loses control.

## 6. Navigation, project selection, and access

The authorized local, Tailscale and Wi-Fi listeners must serve the app shell for both `/<token>/head` and `/<token>/head/`, with its existing base URL and route.
Use the same pairing and authentication decisions as for the other documents; this is an explicit route, not a catch-all for unknown assets or APIs.
Home, Head tower, workspace, session (`?at=` included), and Teams use real links so reload, open in a new tab, and Back/Forward work.
The browser keeps the current view preference; settings links open the named section and returning does not change the saved theme or Zen preference.

For Create and Join, distinguish the folder being browsed from a project the person has selected.
Home may open as the starting folder; it never qualifies as the project.
Wait for a valid explicit selection or explicit confirmation of a valid authorized prefill; an initial render or a later poll cannot select the folder or commit it.
Create cannot submit with no valid project, and Join cannot commit `join-project` with no valid project; a valid `join-start` may still show the existing waiting or needs-project state.
Show a local reason by the picker and keep the server's validation, token use, and join sequence unchanged.
`dirs`, `dirs/places`, `dirs/new`, and the desk native chooser keep the same `pickable` boundary: visible folders within home, with existing resolved-path and hidden-path checks.
Do not add a raw path field to bypass it; pi can still take a valid absolute project path that the browser picker cannot browse.
Describe the real initial folder and Places behavior in the guide.

Provide keyboard access, visible focus, meaningful link and button names, and a predictable focus destination on navigation and on closing a popover or sheet.
Announce meaningful status changes politely without reading every refreshed count; do not rely on color, sound, hover, or motion to convey state.
Use a uniform border on all four sides of a card or none, and honor reduced motion and forced colors.
Put every label, count, empty state, refusal category, and accessible name in both `gui/messages/en.json` and `gui/messages/zh-TW.json`; render server and user text as text.

## 7. Shared pool on the Head tower page

Keep the existing pool fold, order, limit, row visibility, holder, points, and authorized Drop flow.
Use a neutral label for the stored state `open`; the current Taiwanese label 待認領 reads as an invitation to claim even when a row is blocked.
The fold reads the host's existing `PoolRow` projection; it does not read the store, ask a tracker, list a peer's pool, or add a claim or edit button.
The [work-store spec §10](2026-12-11-work-store.md#10-changes-to-the-shared-pool-spec-applied-by-phase-2-and-4-not-now) governs binding: `promote` binds `remote` on the same record, with no `promoted` terminal state.
When a row remains in the view after binding, keep the same `id`, DOM identity, and `item:<uid>` references; show the ticket as an attribute of that row when supplied.
Apply the existing view filter when the record leaves the fold, and never remove or duplicate the row solely because it acquired a ticket.

| Field | Contract and display |
| --- | --- |
| `id` | Existing stable work-store `uid`; use it for row and action identity, never substitute a ticket or alias. |
| `until` | Existing optional epoch milliseconds. A future value supplies the time-block label on an open row; equality or a past value is not a current time block. Preserve any holder state shown on a claimed row. |
| `after` | Existing optional count of all prerequisite items, including finished ones. When no richer wait list is supplied, show a neutral count such as “2 prerequisites.” The count gives neither the list nor its resolution state; `after` alone must not mark a row blocked. |
| `ticket` | Proposed optional display ID of the bound ticket, supplied by the owning service. Render as text; no inferred URL or tracker call. |
| `waitsOn` | Proposed optional `[{link, state, blocking}]`. The server supplies the authorized link token, resolution state, and whether it blocks; the browser does not resolve links or infer authorization or readiness from them. |
| `blockedUntil` | Proposed optional epoch milliseconds for a time block confirmed by the server. Confirm semantics and precedence against `until`, as well as field availability, with the shared-pool owner before implementing the new projection. |

Format times (including existing `due` when shown here) in the browser's time zone and locale, including the date when it is not today and a full timestamp accessible without hover.
If a richer field is absent on an older server, retain the legacy display and never turn missing into clear, landed, or claimable.
When the clock reaches `until`, remove the time-block label without clearing other reported waits or enabling a new action; `open` is a lifecycle state, not a promise that anyone can claim the item.
If structured waits are supplied, show each wait with its state and blocking flag without double-counting the legacy prerequisites; unknown or missing resolution never reads as landed.
The browser changes no wake, nudge, offer, claim, or promotion policy.

## 8. Acceptance and rollout

The design review sees desktop and narrow-phone frames of Home in use, empty, offline, and unknown; Teams editable and read-only; Zen's quiet entry and existing decision card; and the pool fold with time, waits, and a bound ticket.
Include loading, refusal, and reconnect states, plus EN and zh-TW samples with long text and visible keyboard focus.
These frames are the approval artifact, not evidence that the build works.

| Check | Evidence required from the implementation |
| --- | --- |
| A1. Home, setup, duration (G3, G8, G10) | Red-first model tests: absent/empty summary is unknown unless proved otherwise; configured with zero peers is visible; startup, policy refusal, no teams, offline and unsupported remain distinct; a team outage shows real duration or no duration; multi-team devices and duplicate confirms count once. Verify the Teams entry from an empty map and reconnect. |
| A2. Authority (G2, G13; deferred G9, G11, G12) | Red-first presentation tests: Teams forms and Review actions are absent where refused, with roster and authorized answers still present; mount no form side effects there. Pin the existing paired 403s and credential redaction, local desk section visibility, unattended refusals, existing pool access, and local-only events. Check serialized Link, remote-turn, and operate views for no new fields. |
| A3. Routes and picker (G1, G4) | Red-first route tests: both Head paths serve the shell on all three admitted listeners; wrong tokens and unpaired devices still fail or go through existing pairing, and unknown assets/APIs are not a shell. Test home as initial folder, explicit valid selection, return to home, a refused prefill, and outside-home refusal through the desk chooser. Verify a new tab, reload, keyboard selection and Back/Forward. |
| A4. Reminders and modes (G5, G6) | Pin existing Standard chime, notification and badge behavior and the Zen card/reminder split, including Zen with zero Link activity. Run the same confirm through list, card and answer, and verify no double announcement after repaint. Check hidden/unfocused, focused, permission denied, preferences off, join request, and an informational outage with the relevant mode. |
| A5. Pool (G7) | Red-first row tests with a fixed clock for future, exact and past `until`, nonzero `after`, and claimed or standing rows; assert legacy fallback, no false readiness, and local time/date in at least two browser time zones. A positive `after` alone shows the neutral count without a blocked label, including when all prerequisites are finished. After the contract is confirmed, test unknown, landed and still-blocking waits, old payloads, and the same `id` before and after binding. Drop must still name that `id`. |
| A6. Responsive, bilingual, accessible | Capture built-demo screenshots from `npm run gui:demo` for the approved cases, at desktop and phone sizes, in EN and zh-TW, including Standard and Zen; verify theme variants plus keyboard focus, reduced motion and forced colors. Use fixtures only, without live credentials; refresh the applicable README screenshots and both language guides. |

Keep refactor and behavior changes in different commits; characterize current behavior before moving code.
Each implementation slice gets `npm run check:fast`, its narrow tests through `npm run test:one -- <test files>`, and a fresh review at its committed head.
Run new or changed checks red for the named failure before green and record the command, result and SHA.
At integration run `npm run check` and `npm test` once on the joined tree; keep stable guide anchors and the `docs/how-it-works` twins aligned line for line.

| Slice | Release boundary |
| --- | --- |
| S0. Design | Approve the frames and state coverage. Reconfirm the optional pool contract and record any owner decisions before the relevant implementation. |
| S1. Refactor only | Split Teams by read model, roster, and Create/Join; isolate the page's Link presentation state from action and observer lifecycles. If the Zen entry needs extraction, split the menu or navigation seam, not the whole card runtime. Existing tests pin routes, notices, authorization and focus; no UI behavior changes in this commit. |
| S2. Route and presentation fixes | Land the Head route, Teams control visibility, and picker correction in small behavior commits. Extend `tests/gui.test.ts`, `tests/lan-gui.test.ts`, `tests/router.test.ts`, `tests/picker-desk.test.ts`, and the existing Link/desk authority coverage where affected. |
| S3. Home and modes | Land typed Link state, persistent Home summary, accurate duration, and quiet Zen navigation as separate behavior changes where possible. Preserve reminder policy and document it. |
| S4. Pool | Ship G7 for existing `until`/`after` first with `tests/board-view.test.ts` and focused row tests. Add the optional projection in a separate change after the shared-pool owner confirms it. |
| S5. Deferred details | G9, G11 and G12 have no implementation slice until §9 decisions are recorded. |

## 9. Owner decisions still open

- Confirm with the shared-pool owner the optional `ticket`, `waitsOn` and `blockedUntil` projection, its availability, and how `blockedUntil` relates to `until`.
  Use the existing fields when those decisions are pending; ask the boss before changing the audience or which link or ticket details any audience sees.
- Decide whether any of G9, G11 or G12 belongs in the product and where, including whether a newly displayed fact should be visible to the paired audience.
  Recommendation: defer the three details, and do not put delegate information, holder diagnostics, aliases, or secret-step metadata in Home.
- Explicit approval is required for adding any Standard Link reminder or favicon count, moving join requests or status notices into the Zen card queue, widening the picker, or adding a browser action for a pi-only operation or an unattended setup guard.
  This proposal retains the existing policies and does not depend on those changes.
