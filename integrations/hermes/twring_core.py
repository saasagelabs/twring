"""Twring's computer-link protocol, without Hermes: frames, streamed replies, approvals, backoff.

Twring (https://twring.com) carries calls and chats to agents on the owner's own machine over one
outbound WebSocket (`cord-relay/1`), with one channel per call or chat carrying `cord-agent/1`
frames. The wire format is specified in the Twring repository, docs/AGENT_ADAPTER_SPEC.md sections
20 and 22. Kept free of Hermes imports so it can be tested on its own.
"""

from __future__ import annotations

import json
import random
import re
from collections.abc import Iterator
from typing import Any

RELAY_PROTOCOL = "cord-relay/1"
AGENT_PROTOCOL = "cord-agent/1"
DEFAULT_SERVER = "https://api.twring.com"
#: This plugin's version: the relay hello, the User-Agent and plugin.yaml all say the same.
PLUGIN_VERSION = "0.4.0"

#: The one agent this computer offers Twring. `acp` is the closest connector kind Twring knows.
AGENT_ID = "hermes"
AGENT_LABEL = "Hermes"
AGENT_KIND = "acp"

#: Twring links one owner to one computer token, so the whole link is one direct chat.
CHAT_ID = "owner"
OWNER_ID = "owner"

#: Largest single text delta Twring accepts (MAX_AGENT_DELTA_CHARS).
MAX_DELTA_CHARS = 4096
#: Largest frame Twring sends or accepts on the relay (64 KiB native limit plus envelope).
MAX_FRAME_BYTES = 64 * 1024 + 4096
#: Twring's approval card limits.
MAX_APPROVAL_TITLE = 80
MAX_APPROVAL_DESCRIPTION = 200
#: A request too long for its card carries its whole text beside it, once the server
#: (`connector.ready`), this computer (`connector.hello`) and, in a typed turn, the owner's app
#: (`app_features`) all say this. Its limits are in UTF-16 units and in UTF-8 bytes.
APPROVAL_DETAIL = "approval_detail"
#: Word and Excel files (packages/contracts/src/files.ts): said, or Twring never sends one here.
OFFICE_FILES = "office_files"
#: A question with fixed answers as a card (packages/contracts/src/choices.ts), said by all three too.
CHOICES = "choices"
#: This plugin says `busy` in session.ready, so Twring may give it the jobs a call left open
#: (packages/contracts/src/tasks.ts).
AFTER_CALL_JOBS = "after_call_jobs"
MAX_CHOICE_QUESTION, MAX_CHOICE_LABEL, MAX_CHOICE_OPTIONS = 500, 80, 10
CHOICE_EXPIRES_MIN_S, CHOICE_EXPIRES_MAX_S = 10, 1800
MAX_APPROVAL_DETAIL, MAX_APPROVAL_DETAIL_BYTES = 20_000, 48_000
#: Largest event Twring takes in a turn, as sent, and room in it for all but an approval's `detail`.
MAX_EVENT_BYTES, EVENT_REST_BYTES = 64 * 1024, 3072
#: The card's line when Hermes gives no reason, or one that repeats the request.
READ_ALL_FIRST = "Read all of it before you answer."
#: What Twring keeps of one turn's reply, in its own count (UTF-16 units); the rest is cut.
MAX_KEPT_REPLY = 20_000
#: Commands Twring may deliver while another turn runs (`delivery: "control"` on `user.turn`).
CONTROL_COMMANDS = ("stop", "approve", "deny", "status")
#: Twring's limits for the commands its chat offers after "/" (`commands` in `connector.hello`).
MAX_COMMAND_DESCRIPTION = 80
#: The only commands offered, in this order, each if this Hermes has it. Any other, such as one that
#: restarts Hermes or changes its approvals, works as before when typed.
_COMMANDS_OFFERED = (
    "new", "stop", "status", "help", "model", "resume", "sessions", "retry", "compress", "usage", "reasoning",
    "title", "queue",
)
#: How long an approval card may say it waits (`expires_in_s` in packages/contracts/src/agent.ts).
APPROVAL_EXPIRES_MIN_S, APPROVAL_EXPIRES_MAX_S = 10, 600

#: Reconnect waits, as the Twring connector does it: random up to 1, 2, 4, 8, then 15 s (full jitter).
_BACKOFF_S = (1, 2, 4, 8, 15)
#: Close codes of a server restart (going away, service restart): the server is back in a moment.
RESTART_CLOSE_CODES = frozenset({1001, 1012})
#: The first retry after a restart close: this, plus up to as much again.
RESTART_RETRY_S = 0.5
#: Twring sends this header (value ``revoked``) with the 401 that refuses a removed pairing.
PAIRING_HEADER = "x-twring-pairing"


def connector_hello(version: str, commands: list[dict[str, str]] | None = None) -> dict[str, Any]:
    """The first frame on the relay socket."""
    hello = {
        "type": "connector.hello",
        "protocol": RELAY_PROTOCOL,
        "agent_protocol": AGENT_PROTOCOL,
        "agents": [{"id": AGENT_ID, "label": AGENT_LABEL, "kind": AGENT_KIND}],
        "version": version,
        "features": [APPROVAL_DETAIL, OFFICE_FILES, CHOICES, AFTER_CALL_JOBS],
        "control_commands": list(CONTROL_COMMANDS),
    }
    if commands:
        hello["commands"] = commands
    return hello


def command_list(registry: Any) -> list[dict[str, str]]:
    """The commands of this Hermes that Twring offers in its chat."""
    found: dict[str, str] = {}
    for command in registry:
        name = getattr(command, "name", None)
        if name not in _COMMANDS_OFFERED or getattr(command, "cli_only", False):
            continue
        words = no_em_dashes(" ".join(str(getattr(command, "description", "") or "").split()))
        limit = MAX_COMMAND_DESCRIPTION
        while _js_len(_cut(words, limit)) > MAX_COMMAND_DESCRIPTION:
            limit -= 1
        found.setdefault(name, _cut(words, limit))
    return [{"name": name, "description": found[name]} for name in _COMMANDS_OFFERED if name in found]


def says(features: Any, feature: str) -> bool:
    """Whether a `features` or `app_features` list from Twring names `feature`."""
    return isinstance(features, list) and feature in features


def control_command(message: dict[str, Any]) -> str | None:
    """The command of a `user.turn` sent past the turn that runs; None for a normal turn."""
    text = message.get("text")
    if message.get("delivery") != "control" or not isinstance(text, str):
        return None
    word = (text.split() or [""])[0].lower().split("@", 1)[0]
    return word[1:] if word.startswith("/") and word[1:] in CONTROL_COMMANDS else None


def session_ready(tools: bool = False, busy: bool = False) -> dict[str, Any]:
    """The answer to a channel's `session.hello`. Hermes runs its own tools; `tools` says only
    whether the plugin reports when one starts and ends (Hermes's tool hooks are registered).
    `busy` says Hermes still works on an earlier turn, and is left out otherwise (ADR-084)."""
    ready: dict[str, Any] = {
        "type": "session.ready",
        "protocol": AGENT_PROTOCOL,
        "capabilities": {
            "streaming_text": True,
            "cancel": True,
            "activity": True,
            "tools": tools,
            "approvals": True,
        },
    }
    if busy:
        ready["busy"] = True
    return ready


#: Twring's limits for tool events (tool.start / tool.end).
MAX_TOOL_ID_CHARS = 128
MAX_TOOL_NAME_CHARS = 128


def tool_status(status: Any) -> str:
    """A Hermes post_tool_call status as Twring's tool.end status. Blocked counts as an error."""
    if status in ("ok", "success", None, ""):
        return "success"
    if status in ("cancelled", "canceled", "interrupted"):
        return "cancelled"
    return "error"


def tool_name(name: Any) -> str:
    """A tool name Twring accepts (diagnostics only, never shown on the call)."""
    text = str(name or "") or "tool"
    return text[:MAX_TOOL_NAME_CHARS]


def channel_message(channel: str, message: dict[str, Any]) -> dict[str, Any]:
    return {"type": "channel.message", "channel": channel, "message": message}


def parse_frame(raw: str | bytes) -> dict[str, Any] | None:
    """One relay frame as a dict with a string `type`, or None for anything else."""
    if isinstance(raw, bytes):
        return None
    if len(raw.encode("utf-8")) > MAX_FRAME_BYTES:
        return None
    try:
        frame = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
        return None
    return frame


class TurnState:
    """One user turn Twring is waiting on: the events Hermes's answer becomes, in order."""

    def __init__(self, channel: str, turn_id: str, surface: str) -> None:
        self.channel = channel
        self.turn_id = turn_id
        self.surface = surface
        self.takes_detail = False  # the owner's app can show a request too long for its card
        self.takes_choices = False  # the owner's app can show a question with fixed answers
        self.reply = ReplyStream()
        self._seq = 0
        self._message_id: str | None = None
        self.written = 0  # reply text so far, as Twring counts it (UTF-16 units)
        self.files = 0  # files sent on this turn
        self.posted = False  # part of the answer went to the chat as its own message
        self.finished = False
        self.arrival = 0  # its place among the turns and channels that came to the plugin
        self.asked_on: str | None = None  # the call, or typed message, it came on
        self.worked = False  # Hermes ran a tool, sent a file or had other work going while it was open
        self.came_at: float | None = None  # when it came to the plugin (loop time)
        self.hung_up_at: float | None = None  # when the owner hung up on it (loop time)
        self.waited = False  # the caller had waited long without a word when they hung up

    def event(self, event_type: str, /, **fields: Any) -> dict[str, Any]:
        """One event for this turn; `fields` may include Twring's own `kind` (activity events)."""
        seq = self._seq
        self._seq += 1
        return {"type": event_type, "event_id": f"{self.turn_id}-{seq}", "turn_id": self.turn_id, "seq": seq, **fields}

    def text(self, delta: str) -> list[dict[str, Any]]:
        """Events that add `delta` to the spoken or written reply."""
        if self.finished or not delta:
            return []
        events: list[dict[str, Any]] = []
        self.written += _js_len(delta)
        if self._message_id is None:
            self._message_id = f"{self.turn_id}-m"
            events.append(self.event("text.start", message_id=self._message_id))
        for start in range(0, len(delta), MAX_DELTA_CHARS):
            events.append(
                self.event("text.delta", message_id=self._message_id, delta=delta[start : start + MAX_DELTA_CHARS])
            )
        return events

    def paragraph(self, text: str) -> list[dict[str, Any]]:
        """Events that add words of the plugin's own to the reply, apart from Hermes's."""
        self.reply.start_paragraph()
        return self.text(text if self._message_id is None else "\n\n" + text)

    def file(self, name: str, mime_type: str, file_id: str) -> dict[str, Any]:
        """The event that puts an uploaded file on this turn's reply."""
        self.files += 1
        return self.event("file", name=name, mime_type=mime_type, file_id=file_id)

    @property
    def answered(self) -> bool:
        """Whether any part of the answer, words or a file, has gone out for this turn."""
        return self._message_id is not None or self.files > 0 or self.posted

    def finish(self, status: str) -> list[dict[str, Any]]:
        """Ends the turn (`completed`, `failed` or `cancelled`); later text is dropped."""
        if self.finished:
            return []
        self.finished = True
        events: list[dict[str, Any]] = []
        if self._message_id is not None:
            events.append(self.event("text.end", message_id=self._message_id))
        events.append(self.event("done", status=status))
        return events


_EM_DASH = "\u2014"
#: A run of backticks, a line end, or em dashes with the spaces around them.
_DASH_OR_CODE = re.compile(rf"`+|\n|[ \t]*{_EM_DASH}(?:[ \t]*{_EM_DASH})*[ \t]*")
#: Spaces and em dashes a draft ends with, unless a sentence ended before them.
_OPEN_END = re.compile(rf"(?<![.!?:;,\s])[ \t]*{_EM_DASH}[ \t{_EM_DASH}]*\Z|(?<![.!?:;,\s])[ \t]+\Z|{_EM_DASH}[ \t{_EM_DASH}]*\Z")


def no_em_dashes(text: str, *, draft: bool = False) -> str:
    """`text` with every em dash written another way; code between backticks stays as it is.

    The owner never wants one, and a model told so still slips. With `draft` the text may go on: an
    end that depends on what follows is left out, so each draft starts with the one before it."""
    if draft:
        text = _OPEN_END.sub("", text)
    if _EM_DASH not in text:
        return text
    out: list[str] = []
    fence = ""  # the backticks that opened the code we are in
    end = 0
    for found in _DASH_OR_CODE.finditer(text):
        out.append(text[end : found.start()])
        end = found.end()
        token = found.group()
        if token[0] == "`":
            if not fence:
                fence = token
            elif token == fence:
                fence = ""
        elif token == "\n":
            if len(fence) < 3:
                fence = ""
        elif not fence:
            token = _instead_of_dash(text[: found.start()], token, text[end : end + 1])
        out.append(token)
    out.append(text[end:])
    return "".join(out)


def _instead_of_dash(before: str, dash: str, after: str) -> str:
    last = before[-1:]
    if last in ("", "\n", "|", "(", "[", '"'):  # a list item, an empty table cell, the sign itself
        return dash.replace(_EM_DASH, "-")
    ended = last in ".!?:;,"  # a draft sends the spaces after these at once, so they stay
    spaces = dash[: dash.index(_EM_DASH)] if ended else ""
    if after in ("", "\n"):
        return spaces
    if last.isdigit() and after.isdigit() and dash == _EM_DASH:
        return "-"
    if ended:
        return spaces or " "
    return ", "


class ReplyStream:
    """Turns Hermes's streaming drafts (the whole reply so far) into only the words not yet sent.

    Hermes animates one draft id per response and sends the final answer as a normal message; a
    response after a tool call gets a new draft id. Words already spoken cannot be taken back, so a
    draft that rewrites earlier text adds nothing until it grows past what was sent.
    """

    def __init__(self) -> None:
        self._sent = ""
        self._draft_id: int | None = None
        self._spoke = False

    def start_paragraph(self) -> None:
        """Other words went out: a new answer of Hermes's starts on its own line after them."""
        self._spoke = True

    def draft(self, draft_id: int, content: str) -> str:
        if self._draft_id is not None and draft_id != self._draft_id:
            self._sent = ""
        self._draft_id = draft_id
        return self._advance(no_em_dashes(content, draft=True))

    def final(self, content: str, *, exact: bool = False) -> str:
        """The finished answer. Words already sent are not repeated: when only the formatting
        changed (markdown removed, punctuation added), just the new words are added. An answer
        unlike what was sent (a progress note went first) is said whole as a new paragraph: losing
        an answer is worse than repeating a few words. `exact` keeps em dashes: a request for the
        owner's OK shows the command as it will run."""
        self._draft_id = None
        if not exact:
            content = no_em_dashes(content)
        if self._sent == "" or content.startswith(self._sent):
            return self._advance(content)
        sent, said = _words(self._sent), _words(content)
        if sent and said.startswith(sent):
            rest = _after_words(content, len(sent))
            self._sent = content
            return rest if _words(rest) else ""
        self._sent = content
        return "\n\n" + content if content else ""

    def _advance(self, content: str) -> str:
        if self._sent == "":
            if not content:
                return ""
            self._sent = content
            prefix = "\n\n" if self._spoke else ""
            self._spoke = True
            return prefix + content
        if content.startswith(self._sent):
            delta = content[len(self._sent) :]
            self._sent = content
            return delta
        return ""


def _words(text: str) -> str:
    """Letters and digits only, lower case: the words, without formatting."""
    return "".join(c.lower() for c in text if c.isalnum())


def _after_words(text: str, count: int) -> str:
    """What follows the first `count` letters and digits of `text`."""
    seen = 0
    for index, char in enumerate(text):
        if char.isalnum():
            seen += 1
            if seen == count:
                return text[index + 1 :]
    return ""


def _cut(text: str, limit: int) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def approval_required(turn: TurnState, approval_id: str, command: str, description: str) -> dict[str, Any]:
    """Hermes's dangerous-command card as Twring's spoken and tappable approval."""
    fields: dict[str, Any] = {
        "approval_id": approval_id,
        "action": "run_command",
        "title": _cut(f"Run: {command}", MAX_APPROVAL_TITLE),
    }
    reason = _cut(description, MAX_APPROVAL_DESCRIPTION)
    if reason:
        fields["description"] = reason
    return turn.event("approval.required", **fields)


def _js_len(text: str) -> int:
    """The length Twring's server counts: UTF-16 units, so one emoji is two."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


_TURN_CHOICE_ID = re.compile(r"\S{1,128}")
_COMMAND_WORD = re.compile(r"[^\s'\"`;|&()<>,]{4,}")
#: In a path, an address, a number, a setting: what a command says and a plain reason does not.
_NOT_PLAIN = re.compile(r"[\d/\\.=@:$~]")


def approval_detail(command: str, description: str) -> str | None:
    """The whole text of a request too long for its card: the command exactly as Hermes gave it, then
    Hermes's reason. None when Twring would not take all of it: it is never cut."""
    if not any(not char.isspace() and char != "\ufeff" for char in command):
        return None
    reason = str(description or "").strip()
    # For a scheduled job Hermes gives the job again, then its reason on the next line.
    for repeated in (f"{command.lstrip()}\n", f"{command.strip()}\n"):
        if reason.startswith(repeated):
            reason = reason[len(repeated) :].strip()
            break
    text = command if reason in ("", command.strip()) else f"{command}\n\nWhy: {reason}"
    if _js_len(text) > MAX_APPROVAL_DETAIL:
        return None
    try:
        size = len(text.encode("utf-8"))
        # Quotes and line ends take two bytes in the frame, control characters six.
        in_frame = len(json.dumps(text, ensure_ascii=False).encode("utf-8"))
    except UnicodeEncodeError:  # half a character: it could not arrive as it is
        return None
    return text if size <= MAX_APPROVAL_DETAIL_BYTES and in_frame <= MAX_EVENT_BYTES - EVENT_REST_BYTES else None


def approval_summary(command: str, description: str) -> str:
    """One line that says why Hermes asks, for the card of a request that has a `detail`. It shows in
    notifications, so a reason that repeats any of the command is left for the `detail`."""
    line = " ".join(str(description or "").split())
    said = [" ".join(part.split()) for part in command.splitlines()]
    if (
        not line
        or line in " ".join(command.split())
        or any(" " in part and part in line for part in said)
        or any(_NOT_PLAIN.search(word) and word in line for word in _COMMAND_WORD.findall(command))
    ):
        return READ_ALL_FIRST
    if _js_len(line) <= MAX_APPROVAL_DESCRIPTION:
        return line
    line = line[:MAX_APPROVAL_DESCRIPTION]
    while _js_len(line) >= MAX_APPROVAL_DESCRIPTION:
        line = line[:-1]
    return line.rstrip() + "\u2026"


def typed_approval_required(
    turn: TurnState, approval_id: str, command: str, description: str, expires_in_s: float, *, kind: str = "command"
) -> dict[str, Any] | None:
    """The approval card of a typed turn: the whole command, exactly as Hermes gave it, then Hermes's
    reason where both fit. A command that does not fit goes beside the card as `detail` when the
    owner's app can show it. None when it cannot: nobody approves what they cannot read. `kind` is
    Hermes's: a new Hermes also asks about scheduled jobs and file writes."""
    if not command.strip():
        return None
    is_command = kind == "command"
    fields: dict[str, Any] = {
        "approval_id": approval_id,
        "action": "run_command" if is_command else "other",
        "title": "Run a command" if is_command else "Hermes needs your OK",
        "expires_in_s": max(APPROVAL_EXPIRES_MIN_S, min(APPROVAL_EXPIRES_MAX_S, int(expires_in_s))),
    }
    if _js_len(command) <= MAX_APPROVAL_DESCRIPTION:
        reason = str(description or "").strip()
        whole = f"{command}\n\nWhy: {reason}"  # named, or a command with a blank line could pass for both
        shows_reason = reason not in ("", command.strip()) and _js_len(whole) <= MAX_APPROVAL_DESCRIPTION
        return turn.event("approval.required", **fields, description=whole if shows_reason else command)
    detail = approval_detail(command, description) if turn.takes_detail else None
    if detail is None:
        return None
    summary = approval_summary(command, description)
    return turn.event("approval.required", **fields, description=summary, detail=detail)


def choice_required(
    turn: TurnState, choice_id: str, question: str, choices: list[str], *, multiple: bool, expires_in_s: float
) -> dict[str, Any] | None:
    """The card of a question with fixed answers. None when any part of it does not fit: a cut label
    could be mistaken for another, so Hermes then asks in text. The owner may always answer in their
    own words, as Hermes allows. `expires_in_s` of 0 or less is Hermes's "no limit"."""
    labels = [str(choice).strip() for choice in choices]
    if not 2 <= len(labels) <= MAX_CHOICE_OPTIONS or len({" ".join(label.split()).lower() for label in labels}) < len(labels):
        return None
    if any(not label or len(label.splitlines()) != 1 or _js_len(label) > MAX_CHOICE_LABEL for label in labels):
        return None
    question = question.strip()
    if not question or _js_len(question) > MAX_CHOICE_QUESTION or not _TURN_CHOICE_ID.fullmatch(choice_id):
        return None
    if 0 < expires_in_s < CHOICE_EXPIRES_MIN_S:
        return None
    wait = CHOICE_EXPIRES_MAX_S if expires_in_s <= 0 else min(CHOICE_EXPIRES_MAX_S, int(expires_in_s))
    return turn.event(
        "choice.required",
        choice_id=choice_id,
        question=question,
        options=[{"id": f"o{index}", "label": label} for index, label in enumerate(labels)],
        **({"multiple": True} if multiple else {}),
        other=True,
        expires_in_s=wait,
    )


def approval_choice(decision: str) -> str:
    """Twring's yes or no as a Hermes approval choice: yes approves this one command only."""
    return "once" if decision == "approve" else "deny"


def backoff_delays() -> Iterator[float]:
    for step in range(10_000):
        ceiling = _BACKOFF_S[min(step, len(_BACKOFF_S) - 1)]
        yield ceiling * random.random()


def restart_delay() -> float:
    return RESTART_RETRY_S * (1 + random.random())


def pairing_revoked(status: int, headers: Any) -> bool:
    """Only Twring's explicit word unpairs: a bare 401 or 403 (a proxy, a deploy) is retried."""
    if status not in (401, 403) or headers is None:
        return False
    for name, value in headers.items():
        if str(name).lower() == PAIRING_HEADER:
            return str(value).strip().lower() == "revoked"
    return False
