# Opt-in MCP catalog pilot

This ports the host-only part of [DS-Bot #2019](https://github.com/Fei-Craft/DS-Bot/pull/2019) to the desktop runtime. Existing capabilities, skills, chart instructions and UI are unchanged. This is an evaluation-only, default-off backend pilot, not a production migration. No UI option is exposed.

- The authenticated `bot-capability` operation accepts `mode: "catalog", attached: true` for one saved custom MCP per Bot. Passing `attached: false` in the same mode removes the grant. Existing attachments stay always-on. To switch modes, explicitly detach from the old mode and attach in the new mode.
- Only an opted-in Bot sees the short catalog entry and can request activation with `use_pack`. The normal MCP mount, secret scope, credential transport and stdio approval rules still apply. Connector-owned services remain outside the pilot.
- A loaded tool set belongs to the current Agent, not the Bot's other chats or a new conversation part. `drop_pack` removes a session mount at turn end. To roll back the pilot for a Bot, remove its catalog grant with the authenticated operation; existing always-on assignments are unchanged.

## Verification

From `chemclaw-bot/`, after installing the desktop and host test dependencies:

```sh
PACK_CHECK_MODE=always MOCK_FEATURE_PACK=1 MOCK_LOG_TOOLS=1 node dev/bench-windows.mjs pack-always --feature-pack-check
PACK_CHECK_MODE=catalog MOCK_FEATURE_PACK=1 MOCK_LOG_TOOLS=1 node dev/bench-windows.mjs pack-catalog --feature-pack-check
```

Use fresh bench names. The bench uses a separate temporary profile, a local echo MCP, and a scripted model. It sums every model request in a turn, including the activation step and follow-up visual requests. The report is in the test profile as `feature-pack-report.json`. It checks effectful echo results, isolation, end-of-turn unloading, and availability of the existing chart tool.

Example paired run on rc.5. Figures are rough serialized request-length estimates, not provider-reported counts or charges. The isolated Bot was not assigned either mode and serves only as a functional isolation check; auxiliary requests can vary between profile starts.

| Scenario | Always-on calls | Always-on estimate | Catalog calls | Catalog estimate |
| --- | ---: | ---: | ---: | ---: |
| Greeting | 3 | 118,950 | 3 | 118,205 |
| Cold echo | 3 | 120,189 | 4 | 160,817 |
| Warm repeat | 3 | 121,270 | 3 | 122,209 |
| Unassigned Bot | 4 | 58,844 | 3 | 57,774 |

The tiny fixture shows the trade-off: the greeting used slightly less estimated input, but first use added a full model request and warm repeat did not save input. In this fixture, one cold activation cost an estimated 40,628 extra input tokens; the greeting saved 745, so approximately 55 such greetings would offset one cold activation before counting warm repeats (which cost 939 more estimated input tokens each). Do not default-enable or claim billing savings on this evidence. Real provider/cache behavior and the benefit on larger, genuinely infrequent MCP tool sets require separate evidence.
