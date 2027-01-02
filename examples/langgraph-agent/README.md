# Call a LangGraph agent from Twring

Ask “When is the next train?” and the agent checks a timetable. Then say
“Say that again.” The second answer comes from the conversation history.
The model and train times are scripted, so you can try both turns without
a provider account.

## Run it

From the repo root, with Python 3.12 in a virtual environment:

```sh
python -m pip install -r examples/langgraph-agent/requirements.txt
export VOICE_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
python examples/langgraph-agent/agent.py
```

The server listens at `http://127.0.0.1:8789/cord/turns`. To call it from
Twring, put a TLS reverse proxy in front of it. Disable response buffering
so speech and keepalives reach the gateway as they arrive. Choose **Connect
Agent**, then **Web service**, and enter the reachable HTTPS URL ending in
`/cord/turns` and your token. For local development see the
[gateway URL policy](../../docs/ADAPTERS.md).

## Try an interruption

Run the tests from the same virtual environment with Node 24 and pnpm.
They start their own loopback server and use the REST adapter in this checkout.

```sh
pnpm --filter @twring/agent-adapter... install --frozen-lockfile --ignore-scripts
python -m unittest discover -s examples/langgraph-agent -v
```

The first lookup waits until the caller interrupts. The test checks for
cancellation inside the tool. The next turn uses the same session and can
ask a different question. A lookup may have been interrupted just after
LangGraph saved the model's tool call. If that happens, the agent inserts
a matching error result before the new user message. This keeps the history
valid without running the old lookup again.

If you interrupt the agent mid-sentence, you may hear words that never
make it into the conversation history. LangGraph saves the answer when
the model step finishes. Asking “Say that again” after an interruption
can bring back an earlier answer instead.

## Use your own graph

- Replace `TrainModel()` in `graph_for` with a chat model bound to
  `[timetable]`. The model chooses when to call the tool. The stream sends
  model text to speech and uses a separate activity event for the lookup.
- Twring sends the newest message. The checkpointer uses `session_id` as
  the thread ID. Turns for one session run one at a time.
- During quiet periods the server sends a comment every 10 seconds. The
  gateway's idle limit is 30 seconds. The whole turn has a 120-second budget.

This example serves one trusted caller and a read-only tool. Restarting
clears all history and the set of accepted turn IDs. Repeated IDs return
409. After 4,096 turns the server refuses new IDs with 503. For shared
deployments, scope sessions to authenticated users, bound history and store
deduplication records durably. If a tool changes something outside your
process, check the actual outcome before retrying after a disconnect.
