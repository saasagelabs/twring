"""Twring platform adapter for Hermes Agent: call your Hermes from your phone, and let it call you.

Twring (https://twring.com) is a phone app for AI agents. This adapter links the Hermes gateway to
the owner's Twring account as one computer offering one agent, "Hermes", over a single outbound
WebSocket (`cord-relay/1`). Twring does the speech: a live call reaches Hermes as text turns and
Hermes's streamed reply is spoken back; typed chat messages in the Twring app reach the same Hermes
conversation. Dangerous-command approvals become Twring's spoken and tappable approvals, and
scheduled-job results ring the owner's phone.

Setup: `hermes twring link` (or `hermes gateway setup`, then Twring), then `hermes gateway`.
Env: TWRING_TOKEN (the computer token `link` saves), TWRING_SERVER (default https://api.twring.com),
TWRING_ALLOWED_USERS (`owner`, written by `link`), TWRING_HOME_CHANNEL (cron target, `owner`),
TWRING_RING_ON_DELIVERY (ring for scheduled-job results, default true).
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import contextvars
import datetime
import hashlib
import itertools
import json
import logging
import os
import re
import uuid
import weakref
from typing import Any, Callable, Optional
from urllib.request import url2pathname

from gateway.config import Platform
from gateway.platforms._shared import get_scoped_secret, seed_extra_from_env
from gateway.platforms.base import BasePlatformAdapter, ExecApprovalPrompt, SendResult
from gateway.platforms.event import MessageEvent, MessageType, ProcessingOutcome
from gateway.platforms.helpers import MessageDeduplicator, platform_http_client

try:
    from gateway.platforms.base import cache_document_from_bytes_async, cache_image_from_bytes_async
except ImportError:  # a Hermes that cannot save files: each one is reported as not opened
    cache_document_from_bytes_async = cache_image_from_bytes_async = None  # type: ignore[assignment]

try:
    from gateway.platforms.base import EphemeralReply, coerce_plaintext_gateway_command
except ImportError:  # a Hermes whose /new cannot be checked: conversations go on as they were
    EphemeralReply = coerce_plaintext_gateway_command = None  # type: ignore[assignment,misc]

try:  # loaded by Hermes as a package
    from .twring_core import (
        AGENT_ID,
        CHAT_ID,
        DEFAULT_SERVER,
        PLUGIN_VERSION,
        MAX_FRAME_BYTES,
        MAX_TOOL_ID_CHARS,
        OWNER_ID,
        TurnState,
        approval_choice,
        approval_detail,
        approval_required,
        choice_required,
        command_list,
        RESTART_CLOSE_CODES,
        backoff_delays,
        pairing_revoked,
        restart_delay,
        channel_message,
        MAX_KEPT_REPLY,
        connector_hello,
        control_command,
        no_em_dashes,
        parse_frame,
        says,
        session_ready,
        tool_name,
        tool_status,
        typed_approval_required,
        APPROVAL_DETAIL,
        CHOICES,
        MAX_APPROVAL_DESCRIPTION,
        MAX_APPROVAL_DETAIL,
    )
    from .twring_files import (
        EXTS_BY_MIME,
        FILE_TIMEOUT_S,
        MAX_FILES,
        FileRefused,
        SentFile,
        TurnFile,
        clean_name,
        fetch_turn_file,
        not_opened_line,
        not_sent_line,
        parse_attachments,
        post_files,
        saved_name,
        upload_files,
    )
    from .twring_link import LinkError, Posted, check_server, post_chat_message, post_ring
    from .twring_calls import (
        note_answered,
        register_asker,
        register_detail_check,
        register_finder,
        register_waiter,
        shared,
        unregister_asker,
        unregister_detail_check,
        unregister_finder,
        unregister_waiter,
    )
    from .twring_outbound import files_allowed
except ImportError:  # loaded directly (tests)
    from twring_core import (  # type: ignore[no-redef]
        AGENT_ID,
        CHAT_ID,
        DEFAULT_SERVER,
        PLUGIN_VERSION,
        MAX_FRAME_BYTES,
        MAX_TOOL_ID_CHARS,
        OWNER_ID,
        TurnState,
        approval_choice,
        approval_detail,
        approval_required,
        choice_required,
        command_list,
        RESTART_CLOSE_CODES,
        backoff_delays,
        pairing_revoked,
        restart_delay,
        channel_message,
        MAX_KEPT_REPLY,
        connector_hello,
        control_command,
        no_em_dashes,
        parse_frame,
        says,
        session_ready,
        tool_name,
        tool_status,
        typed_approval_required,
        APPROVAL_DETAIL,
        CHOICES,
        MAX_APPROVAL_DESCRIPTION,
        MAX_APPROVAL_DETAIL,
    )
    from twring_files import (  # type: ignore[no-redef]
        EXTS_BY_MIME,
        FILE_TIMEOUT_S,
        MAX_FILES,
        FileRefused,
        SentFile,
        TurnFile,
        clean_name,
        fetch_turn_file,
        not_opened_line,
        not_sent_line,
        parse_attachments,
        post_files,
        saved_name,
        upload_files,
    )
    from twring_link import LinkError, Posted, check_server, post_chat_message, post_ring  # type: ignore[no-redef]
    from twring_calls import (  # type: ignore[no-redef]
        note_answered,
        register_asker,
        register_detail_check,
        register_finder,
        register_waiter,
        shared,
        unregister_asker,
        unregister_detail_check,
        unregister_finder,
        unregister_waiter,
    )
    from twring_outbound import files_allowed  # type: ignore[no-redef]

logger = logging.getLogger(__name__)

TEXT_TURN_TAG = "[Twring message]"
# Hermes keeps the instructions a conversation started with, so one that began on a plugin without
# files never learns of them from CALL_HINT. The first typed message after a start says it once, and
# only while the owner has files from Hermes turned on.
FILES_NOTE = (
    "[Twring: your owner lets you send files here. To send a photo, PDF, Word, Excel or text file, write "
    "MEDIA:<absolute path> on its own line in your reply.]"
)
# The same for the work list, on calls too: most owners update the plugin and then just call.
TASKS_NOTE = (
    "[Twring: you have a work list now. When your owner asks for something that takes more than your "
    "reply, write it down with twring_task in the same turn, then start. You can also take on a job for "
    "after the call, even if you said earlier that you cannot: write it down, and Twring may give it "
    "back to you once the call ends. Only for what they ask from now on: do not bring up or take on "
    "earlier requests by yourself, unless Twring gives you one. Don't mention this note.]"
)
# Words of CALL_HINT that a conversation from before the jobs after a call does not have.
AFTER_CALL_WORDS = "Twring may give you the jobs"
#: How long a new conversation waits for work still running in the old one, and how long Hermes may
#: then take to start it (its own cleanup steps get up to 30 and 10 s). On a call it is all silence.
FRESH_WAIT_S, FRESH_CALL_WAIT_S = 20.0, 5.0
FRESH_RESET_S, FRESH_CALL_RESET_S = 60.0, 15.0
# Said to Hermes with the first words on a channel whose new conversation could not start.
NOT_FRESH_NOTE = (
    "[Twring: your owner asked to start a new conversation, but it could not start. This is still the "
    "old one. Say so in one short sentence, then answer. They can start one again later.]"
)
NOT_FRESH_BUSY_NOTE = NOT_FRESH_NOTE.replace(
    "could not start.", "could not start because you are still working on something."
)


class Choice:
    """The question a typed turn shows as a card, while Hermes waits for its answer."""

    def __init__(self, turn: TurnState, choice_id: str, labels: dict[str, str], entry: Any) -> None:
        self.turn = turn
        self.choice_id = choice_id
        self.labels = labels  # option id -> the choice exactly as Hermes gave it
        self.entry = entry  # Hermes's own record of the wait: it keeps the answer


class FreshBox:
    """One `/new` the plugin runs itself: what Hermes answered, and whether its question may still be."""

    def __init__(self) -> None:
        self.open = True
        self.reply: Any = None
        self.error: Optional[Exception] = None


#: The request Hermes is about to show: the command and its reason, while its card is measured.
_ASKING: "contextvars.ContextVar[Optional[tuple[str, str]]]" = contextvars.ContextVar("twring_asking", default=None)
_FRESH_BOX: "contextvars.ContextVar[Optional[FreshBox]]" = contextvars.ContextVar("twring_fresh", default=None)
#: A job's files come one by one with no turn to count them by: "files are off" is said once in this time.
FILES_OFF_AGAIN_S = 60.0
#: Twring ends a quiet turn after 30 s; a working Hermes says so at least this often.
ACTIVITY_EVERY_S = 10.0
#: How long `connect()` waits for Twring to accept the link before reporting a failure.
READY_TIMEOUT_S = 20.0
#: How long Hermes waits for an approval when it does not say (its own `approvals.timeout` default).
APPROVAL_WAIT_S = 300
#: How long a typed command that went past the running turn waits for Hermes's reply before it ends
#: without one (Twring gives it 60 s). A later reply is its own chat message.
CONTROL_REPLY_S = 5.0
#: The longest command a phone card shows without opening it; a longer one is never asked on a call.
MAX_PHONE_COMMAND = 500
#: A request shown this briefly before `/approve` came was not read: the owner meant the one before it.
READ_S = 3.0
#: How long after "it was answered" Hermes's hook may take to say with what.
CHOICE_S = 5.0
#: How long new turns wait for a typed `/stop` to end the run (Hermes gives that about 5 s).
STOP_HOLD_S = 10.0
#: What the plugin itself answers to a typed `/approve` or `/deny`.
APPROVE_ALONE = "Only /approve on its own works here: it allows one command, once. Nothing was approved."
DENY_ALONE = "/deny says no to one request, so all, session and always don't work here. Nothing was changed."
NOTHING_RUNS = "Nothing is running."
NOTHING_WAITS = "Nothing in this conversation is waiting for your OK."
NOT_FROM_HERE = "That request can't be answered from here. Answer it at the computer."
NOT_APPROVED_HERE = (
    "That request can't be approved from here, so nothing was approved. "
    "Type /deny to say no, or answer it at the computer."
)
SHOW_ALL_FIRST = (
    "That request is too long to allow by typing, so nothing was approved. Open it with \"Show all\" "
    "on its card and allow it there, or type /deny to say no."
)
USE_THE_BUTTONS = "Use the buttons on the card to answer that one."
JUST_ASKED = "Another request has just come up, so nothing was approved. Read it, then answer it."
SEVERAL_WAIT = "More than one request is waiting, so nothing was approved. "
#: What a caller hears when the answer to their words was only a file, or went out before they called.
IN_THE_CHAT = "The answer is in your Twring chat."
#: The marks with which Hermes ends a call, in any letter case, as the Twring server reads them.
_HANGUP_MARK = re.compile(r"⟪hangup⟫|\[\[hangup\]\]", re.IGNORECASE)
#: How long a turn Hermes returned from unanswered waits for the answer Hermes owes it.
AWAIT_ANSWER_S = 600.0
#: A reply this short, this soon after the hang-up, that no tool worked for is the end of the talk.
PARTING_CHARS = 80
PARTING_S = 10.0
#: A caller who waited this long without a word before hanging up wants even a short, quick answer.
SILENT_WAIT_S = 15.0
#: How long fetching all the files of one turn may take before Hermes gets the turn without the rest.
OPEN_FILES_S = 150.0
#: How long a scheduled job sent without the gateway may spend uploading its files: Hermes gives the
#: whole delivery 60 s, and a slow file must not cost the owner the words.
STANDALONE_FILES_S = 35.0

#: WebSocket close codes the Twring server uses on the relay socket (packages/contracts RELAY_CLOSE).
CLOSE_HELLO_REFUSED = 4400
CLOSE_REVOKED = 4403
CLOSE_REPLACED = 4409

#: Hermes's own note after a turn ("💾 Self-improvement review: Memory updated"), not an answer.
_REVIEW_NOTE = re.compile(r"\s*💾\s*Self-improvement review:", re.IGNORECASE)
_TRUTHY = {"1", "true", "yes", "on"}
#: Longest call or message id a task may name (`source` in packages/contracts/src/tasks.ts).
MAX_CALL_ID_CHARS = 200

#: Whether Hermes's pre_tool_call and post_tool_call hooks are registered, so Twring is told when a
#: tool runs (session.ready then declares `tools`). Without them Twring is never told, and must
#: never assume a turn did nothing.
_TOOL_HOOKS = False
#: Live adapters, for the tool hooks (they run on Hermes's agent worker thread, not the loop).
_ADAPTERS: "weakref.WeakSet[TwringAdapter]" = shared("adapters", weakref.WeakSet)

CALL_HINT = (
    "You are connected to your owner through Twring, by live phone calls and by typed messages, "
    "in one conversation. On a call everything you write is spoken aloud as you write it, and your "
    "owner cannot see or scroll back. Answer first, in one to three short sentences, then stop and "
    "let them talk; they will ask for more. Plain speech only: no markdown, lists, tables, code, "
    "paths, IDs or links. Summarise instead of listing, and offer to put details in the chat. Ask "
    "one question at a time and end your reply there. Speech recognition mishears words: if a "
    "request is unclear, ask, and before anything hard to undo, read the key detail back. Twring "
    "already says a short holding line while you work, so do not start with 'one moment'. Before "
    "a command that needs approval, say in one sentence what you will run and why; Twring then "
    "asks your owner to say yes or no. If they talk over you, answer what they just said. Stay on "
    "the line until your owner says goodbye or asks you to hang up; only then end that reply with "
    "⟪hangup⟫. Finishing an answer or giving your news does not end the call. A turn that starts "
    f"with {TEXT_TURN_TAG} was typed in the Twring chat: answer in normal written text; markdown, "
    "lists and code are fine there, and the call rules do not apply. Strict rule, on calls, in the "
    "chat, in messages and in rings: never use em dashes; use a comma, a colon, parentheses or a new "
    "sentence. If a call ends while you are "
    "still working on something your owner asked for, keep going and finish it: your final reply "
    "reaches their Twring chat, and Twring may ring them with it. Sending files is off until your "
    "owner turns it on with `hermes twring files on`: that is their choice, so never run it or change "
    "it yourself. When it is on, send a photo, PDF, Word, Excel or text file by writing MEDIA:<absolute path> on "
    "its own line; on a call it goes to their Twring chat, so say it goes there. When it is off, only "
    "your words arrive. To reach your owner later, use "
    "the twring_message_owner tool, or twring_ring_owner when they must act now; a cron job that "
    "delivers to twring also rings them. When they ask for something that takes "
    "more than your reply, write it down with twring_task in the same turn, then start. After a call, "
    "Twring may give you the jobs on that list that are still working back once, in a typed turn that "
    "says so: do them in that turn, never start one twice, and set the state of each. Your full Twring instructions are in the skill "
    "twring:twring. Never read or use TWRING_TOKEN, and never call the Twring server yourself."
)


def _setting(name: str, extra: dict, key: str, default: str = "") -> str:
    """Env (the active profile's secret scope) wins over config.yaml ``extra``."""
    value = get_scoped_secret(name)
    if value is None or str(value).strip() == "":
        value = extra.get(key, default)
    return str(value or "").strip()


def _socket_url(server: str) -> str:
    if server.startswith("https://"):
        return "wss://" + server[len("https://") :] + "/v1/connectors/socket"
    return "ws://" + server[len("http://") :] + "/v1/connectors/socket"


def _turn_key(channel: str, turn_id: str) -> str:
    """A Twring server before 2026-12-27 numbers turns per call, so a turn is unique only within its channel;
    Hermes refuses a repeated message id, so the key names both."""
    return f"{channel}/{turn_id}"


def _first_sentence(text: str, limit: int = 140) -> str:
    clean = " ".join(text.replace("⟪hangup⟫", " ").split())
    for index, char in enumerate(clean):
        if char in ".!?" and (index + 1 == len(clean) or clean[index + 1] == " "):
            clean = clean[: index + 1]
            break
    return clean if len(clean) <= limit else clean[: limit - 1].rstrip() + "…"


class TwringAdapter(BasePlatformAdapter):
    """Twring as a Hermes messaging platform: one owner, one direct chat, calls and typed turns."""

    # Twring's approval card on a call holds a short preview; longer commands get Hermes's Deny-only card.
    _EA_CMD_BUDGET = 160

    def _exec_approval_cmd_budget(self, description: str, smart_denied: bool) -> int:
        """A typed turn's card shows more, and most where the owner can open the whole text. Hermes sends
        a command over this as a message first. It may ask on its agent thread, so this only reads:
        which turn asks is settled when the card is sent."""
        turns = self._may_ask()
        if not turns or any(turn.surface != "text" for turn in turns):
            return super()._exec_approval_cmd_budget(description, smart_denied)
        asking = _ASKING.get()
        if all(turn.takes_detail for turn in turns) and (asking is None or approval_detail(*asking) is not None):
            return 3 * MAX_APPROVAL_DETAIL  # Hermes takes its own code marks, up to twice the text, off it
        return MAX_APPROVAL_DESCRIPTION

    def _may_ask(self) -> list[TurnState]:
        """The turns a request of Hermes's may come from now. Read from other threads too."""
        current = self._current
        if current is not None and not current.finished:
            return [current]
        # Copied in one step: the loop may change it meanwhile.
        return [turn for turn in dict(self._turns).values() if not turn.finished]

    async def send_exec_approval(self, chat_id: str, command: str, session_key: str,
                                 description: Optional[str] = None, *args, **kwargs) -> SendResult:
        """Hermes's own, told what it measures: only a command the card can carry whole skips the
        message that goes before it."""
        asking = _ASKING.set((str(command or ""), str(description or "")))
        try:
            return await super().send_exec_approval(chat_id, command, session_key, description, *args, **kwargs)
        finally:
            _ASKING.reset(asking)

    def _phone_takes_detail(self, token: str, session_key: str) -> bool:
        """What this link knows for the phone-approval transport (see twring_calls.DetailCheck). A
        call asks as it always did: its owner cannot read a long text, and must not wait in silence."""
        if token != self._token or not self._server_takes_detail:
            return False
        orphans = dict(self._orphan_text)
        return not _is_twring_session(session_key) or not any(
            turn.surface != "text" and _turn_key(turn.channel, turn.turn_id) not in orphans
            for turn in self._may_ask()
        )

    def __init__(self, config, **kwargs):
        super().__init__(config=config, platform=Platform("twring"))
        extra = getattr(config, "extra", {}) or {}
        self._token = _setting("TWRING_TOKEN", extra, "token")
        raw_server = _setting("TWRING_SERVER", extra, "server", DEFAULT_SERVER) or DEFAULT_SERVER
        try:
            self._server: Optional[str] = check_server(raw_server)
        except LinkError:
            self._server = None
        self._ring_on_delivery = _setting("TWRING_RING_ON_DELIVERY", extra, "ring_on_delivery", "true").lower() in _TRUTHY
        self._ws: Any = None
        self._send_lock = asyncio.Lock()
        self._task: Optional[asyncio.Task] = None
        self._ready = asyncio.Event()
        self._stopping = False
        self._fatal: Optional[tuple[str, str]] = None
        self._server_takes_detail = False  # this link's server said `approval_detail`
        self._server_takes_choices = False  # and `choices`
        self._choice: Optional[Choice] = None  # Twring takes one question a turn, and Hermes asks one
        self._channels: dict[str, str] = {}  # channel -> agent session id (once hello'd)
        self._call_ids: dict[str, str] = {}  # channel -> the call or typed message it carries
        self._turns: dict[str, TurnState] = {}  # turn key -> turn still owed an answer
        self._current: Optional[TurnState] = None  # the turn Hermes is answering now
        self._last_activity: dict[str, float] = {}
        # approval id -> (session key, turn key, future), for the cards on calls and typed turns: the
        # future is set when the approval came from the phone-approval transport, which waits on it
        # instead of Hermes's gateway card.
        self._approvals: dict[str, tuple[str, str, Optional[concurrent.futures.Future]]] = {}
        # approval id -> (open turn, task that says it waits), while a phone card for it waits.
        self._holds: dict[str, tuple[TurnState, asyncio.Task]] = {}
        # task -> the turn it is giving to Hermes, which answers a command there and then while it works.
        self._handing: dict[Optional[asyncio.Task], str] = {}
        # approval ids of this chat on a phone card now, with an open turn or not.
        self._on_phone_card: set[str] = set()
        # approval id -> when its typed card had gone out (loop time, and place among the arrivals), or
        # None for a card that shows only a part: allowed on the phone, under the whole text.
        self._card_at: dict[str, Optional[tuple[float, int]]] = {}
        # approval id -> [session key, command, when the owner got it], for requests Hermes asks in
        # its own words. None until that message, with the whole command in it, went out.
        self._in_words: dict[str, list[Any]] = {}
        self._waiter = ApprovalWaiter(self)
        self._orphan_text: dict[str, str] = {}  # turn key -> reply text after its call hung up
        # turn key -> the start of that text already sent to the chat without an answer, its
        # idempotency key and its origin: Twring may have it, so it only ever goes again as the
        # same message.
        self._unsure: dict[str, tuple[str, str, str]] = {}
        self._started: set[str] = set()  # turn keys Hermes has begun working on
        self._runs: dict[asyncio.Task, str] = {}  # Hermes's task for a turn -> the turn's key
        self._stopped: set[str] = set()  # turn keys the owner cancelled, so Hermes was stopped
        self._failed: set[str] = set()  # turn keys whose run Hermes says failed: their text is an error, not a result
        self._own_ids: set[str] = set()  # message ids of the plugin's own `/stop` commands
        # Typed commands sent past the running turn. Never in `_turns`: nothing Hermes says for the
        # running turn may land on one, and a reply to one never lands on the running turn.
        self._controls: dict[str, TurnState] = {}  # turn key -> command still owed an answer
        # Turn keys of commands, answered ones too, oldest first -> whether Twring cancelled it.
        self._control_ids: dict[str, bool] = {}
        self._review_asked = False  # the owner typed /refine and waits for its result
        # Order of arrival, for what was there before a command. Not a clock: on Windows two frames
        # in a row can have the same time.
        self._arrivals = itertools.count(1)
        self._opened_as: dict[str, int] = {}  # channel -> its place in that order
        self._files_noted = False  # FILES_NOTE goes out once per start
        self._tasks_told: set[str] = set()  # session ids looked at for TASKS_NOTE since this start
        self._fresh: dict[str, asyncio.Task] = {}  # channel -> the new conversation it waits for
        self._not_fresh: dict[str, str] = {}  # channel -> the note that its new one could not start
        self._reset_lock = asyncio.Lock()  # held while Hermes changes session: no turn goes in
        self._files_off_told = ""  # the last turn whose owner heard that sending files is off
        # The last turn whose owner heard that sending files is off, and when they last heard it.
        self._files_off_told, self._files_off_at = "", float("-inf")
        # One gateway serves every Hermes profile, each with its own adapter: the owner's choice about
        # files is always read in the profile this one was made in, like its token above.
        self._profile = contextvars.copy_context()
        self._joined: dict[str, str] = {}  # turn key -> key of the run it arrived during
        self._awaiting: dict[str, float] = {}  # turn key -> when Hermes returned from it unanswered
        self._tasks: set[asyncio.Task] = set()  # background tasks, kept so they are not collected
        self._intakes: set[asyncio.Task] = set()  # typed turns not with Hermes yet: files opening, or behind one
        self._intake_lock = asyncio.Lock()  # first come, first served, so typed turns keep their order
        self._opening: dict[str, asyncio.Task] = {}  # turn key -> its intake, until Hermes has the turn
        self._dedup = MessageDeduplicator(ttl_seconds=600)
        self._http: Any = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None  # for Hermes's tool hooks
        self._tool_calls: dict[str, tuple[TurnState, str]] = {}  # Hermes tool key -> (turn, Twring id)

    @property
    def name(self) -> str:
        return "Twring"

    # ── Connection ────────────────────────────────────────────────────────────────────────────

    def _fail(self, code: str, message: str, *, retryable: bool) -> bool:
        self._set_fatal_error(code, message, retryable=retryable)
        return False

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        if not self._token:
            return self._fail("config_missing", "Twring is not linked: run `hermes twring link`.", retryable=False)
        if self._server is None:
            return self._fail("config_invalid", "TWRING_SERVER must be an https:// address.", retryable=False)
        fingerprint = hashlib.sha256(self._token.encode()).hexdigest()[:16]
        if not self._acquire_platform_lock("twring", fingerprint, "Twring link"):
            return False
        self._stopping = False
        self._fatal = None
        self._ready.clear()
        self._loop = asyncio.get_running_loop()
        _ADAPTERS.add(self)
        register_asker(self._ask_in_call)
        register_waiter(self._waiter)
        register_finder(self._asked_on)
        register_detail_check(self._phone_takes_detail)
        self._http = platform_http_client(headers={"User-Agent": f"twring-hermes/{PLUGIN_VERSION}"}, follow_redirects=False)
        self._task = asyncio.create_task(self._run())
        try:
            await asyncio.wait_for(self._ready.wait(), timeout=READY_TIMEOUT_S)
        except asyncio.TimeoutError:
            pass
        if self._fatal is not None:
            code, message = self._fatal
            await self.disconnect()
            return self._fail(code, message, retryable=False)
        if not self._ready.is_set():
            await self.disconnect()
            return self._fail("connect_timeout", "Could not reach the Twring server.", retryable=True)
        self._mark_connected()
        logger.info("Twring: linked to %s", self._server)
        return True

    async def disconnect(self) -> None:
        self._stopping = True
        _ADAPTERS.discard(self)
        unregister_asker(self._ask_in_call)
        unregister_waiter(self._waiter)
        unregister_finder(self._asked_on)
        unregister_detail_check(self._phone_takes_detail)
        self._end_holds()
        self._deny_lost_cards()
        self._release_call_approvals()
        self._loop = None
        with contextlib.suppress(Exception):
            self._release_platform_lock()
        self._mark_disconnected()
        if self._ws is not None:
            with contextlib.suppress(Exception):
                await self._ws.close(code=1000)
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
        self._task = None
        for task in list(self._tasks):
            task.cancel()
        self._tasks.clear()
        if self._http is not None:
            with contextlib.suppress(Exception):
                await self._http.aclose()
            self._http = None

    async def _run(self) -> None:
        """Keeps the link up: connect, hello, read; on a drop, wait and connect again."""
        from websockets.asyncio.client import connect as ws_connect
        from websockets.exceptions import ConnectionClosed, InvalidStatus

        delays = backoff_delays()
        while not self._stopping:
            close_code: Optional[int] = None
            connected = False
            try:
                async with ws_connect(
                    _socket_url(self._server or DEFAULT_SERVER),
                    additional_headers={"Authorization": f"Bearer {self._token}"},
                    user_agent_header=f"twring-hermes/{PLUGIN_VERSION}",
                    max_size=MAX_FRAME_BYTES,
                    # A dead link is found within 30 s, like Twring's own pings.
                    ping_interval=15,
                    ping_timeout=15,
                    open_timeout=15,
                ) as ws:
                    self._ws = ws
                    await self._send({**connector_hello(PLUGIN_VERSION, _hermes_commands())})
                    async for raw in ws:
                        frame = parse_frame(raw)
                        if frame is None:
                            continue
                        if frame["type"] == "connector.ready":
                            delays = backoff_delays()
                            connected = True
                            self._server_takes_detail = says(frame.get("features"), APPROVAL_DETAIL)
                            self._server_takes_choices = says(frame.get("features"), CHOICES)
                            self._ready.set()
                            self._mark_connected()
                            continue
                        await self._on_frame(frame)
            except InvalidStatus as error:
                response = getattr(error, "response", None)
                status = getattr(response, "status_code", 0)
                # Only Twring's explicit revoke word unpairs; a bare 401 or 403 is retried.
                if pairing_revoked(status, getattr(response, "headers", None)):
                    self._fatal = ("auth_failed", "Twring refused this link. Run `hermes twring link` again.")
            except ConnectionClosed as error:
                close_code = getattr(getattr(error, "rcvd", None), "code", None)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.debug("Twring: link dropped", exc_info=True)
            finally:
                self._ws = None
                # The next one may be an older server.
                self._server_takes_detail = self._server_takes_choices = False
            if close_code == CLOSE_REVOKED:
                self._fatal = ("revoked", "This computer was removed in the Twring app. Run `hermes twring link` again.")
            elif close_code == CLOSE_REPLACED:
                self._fatal = ("replaced", "Another program took over this Twring link (is twring-connect running too?).")
            elif close_code == CLOSE_HELLO_REFUSED:
                self._fatal = ("protocol", "The Twring server refused this plugin version.")
            self._drop_open_turns()
            if self._fatal is not None:
                code, message = self._fatal
                logger.warning("Twring: %s", message)
                self._set_fatal_error(code, message, retryable=False)
                self._mark_disconnected()
                self._ready.set()
                return
            self._mark_disconnected()
            if self._stopping:
                return
            if close_code in RESTART_CLOSE_CODES and connected:
                # The server is restarting: it is back in a moment.
                await asyncio.sleep(restart_delay())
                continue
            await asyncio.sleep(next(delays))

    async def _send(self, frame: dict[str, Any]) -> bool:
        ws = self._ws
        if ws is None:
            return False
        text = json.dumps(frame, ensure_ascii=False, separators=(",", ":"))
        if len(text.encode("utf-8")) > MAX_FRAME_BYTES:
            logger.warning("Twring: dropped an oversized frame")
            return False
        async with self._send_lock:
            try:
                await ws.send(text)
                return True
            except Exception:
                logger.debug("Twring: send failed", exc_info=True)
                return False

    async def _emit(self, turn: TurnState, events: list[dict[str, Any]]) -> bool:
        """Whether every event went out on the turn's channel."""
        if turn.channel not in self._channels:
            logger.info("Twring: channel %s is closed; %d event(s) for turn %s not sent", turn.channel, len(events), turn.turn_id)
            return False
        sent = [await self._send(channel_message(turn.channel, event)) for event in events]
        return all(sent)

    def _drop_open_turns(self) -> None:
        """A dropped link fails Twring's running turn there; Hermes's answer goes to the chat instead."""
        for key, turn in list(self._turns.items()):
            if not turn.finished:
                self._orphan_text.setdefault(key, "")
        self._choice = None  # Hermes goes on waiting: the owner's next message answers it, as before
        self._deny_lost_cards()
        self._release_call_approvals()
        self._end_holds()
        self._drop_controls()
        self._channels.clear()
        self._opened_as.clear()
        self._call_ids.clear()
        self._not_fresh.clear()

    def _drop_controls(self, channel: Optional[str] = None) -> None:
        """Commands on a closed channel (or on all of them) can no longer be answered there."""
        for key, turn in list(self._controls.items()):
            if channel in (None, turn.channel):
                self._controls.pop(key, None)

    # ── Twring → Hermes ───────────────────────────────────────────────────────────────────────

    async def _on_frame(self, frame: dict[str, Any]) -> None:
        kind = frame["type"]
        channel = frame.get("channel")
        if not isinstance(channel, str):
            return
        if kind == "channel.open":
            if frame.get("agent") != AGENT_ID:
                await self._send(channel_message(channel, {"type": "session.error", "code": "agent_error"}))
                await self._send({"type": "channel.close", "channel": channel})
                return
            self._channels[channel] = ""
            self._opened_as[channel] = next(self._arrivals)
            if frame.get("fresh_session") is True:
                self._fresh[channel] = task = self._spawn(self._start_fresh(channel))
                task.add_done_callback(lambda _: self._fresh.pop(channel, None))
            return
        if kind == "channel.close":
            self._channels.pop(channel, None)
            self._opened_as.pop(channel, None)
            self._call_ids.pop(channel, None)
            self._not_fresh.pop(channel, None)
            self._end_holds(channel)
            self._drop_controls(channel)
            for key, turn in self._turns.items():
                if turn.channel == channel and not turn.finished:
                    # Hung up mid-answer: the rest of the reply goes to the chat (and may ring).
                    self._hung_up(key, turn)
            return
        if kind != "channel.message" or channel not in self._channels:
            return
        message = frame.get("message")
        if not isinstance(message, dict):
            return
        await self._on_agent_message(channel, message)

    async def _on_agent_message(self, channel: str, message: dict[str, Any]) -> None:
        kind = message.get("type")
        if kind == "session.hello":
            self._channels[channel] = str(message.get("session_id") or "")
            call_id = message.get("call_id")
            if isinstance(call_id, str) and 0 < len(call_id) <= MAX_CALL_ID_CHARS:
                self._call_ids[channel] = call_id
            await self._send(channel_message(channel, session_ready(tools=_TOOL_HOOKS, busy=self._still_working())))
        elif kind == "ping":
            await self._send(channel_message(channel, {"type": "pong", "id": message.get("id")}))
        elif kind == "user.turn":
            await self._on_user_turn(channel, message)
        elif kind == "turn.cancel":
            await self._on_turn_cancel(channel, message)
        elif kind == "approval.decision":
            await self._on_approval_decision(message)
        elif kind == "choice.answer":
            await self._on_choice_answer(channel, message)
        elif kind == "choice.cancel":
            await self._on_choice_cancel(channel, message)

    def _hung_up(self, key: str, turn: TurnState) -> None:
        if key not in self._orphan_text:  # not after a dropped link, or a second time
            self._orphan_text[key] = ""
            turn.hung_up_at = asyncio.get_running_loop().time()
            turn.waited = (
                not turn.answered and turn.came_at is not None and turn.hung_up_at - turn.came_at >= SILENT_WAIT_S
            )

    async def _on_turn_cancel(self, channel: str, message: dict[str, Any]) -> None:
        """Twring cancels a running turn only when the owner's next turn replaces it (`superseded`;
        ADR-015: talking over the agent or saying "stop" cuts its speech, not its work, ADR-017),
        when the turn times out, or as the call ends. A replaced or timed-out turn's run is stopped,
        as Twring's own connector aborts it; a hang-up (`call_ended`) lets Hermes finish (ADR-030)
        and its answer goes to the chat."""
        key = _turn_key(channel, str(message.get("turn_id")))
        if key in self._control_ids:  # only that command ends, never the turn it was typed beside
            self._control_ids[key] = True
            await self._end_control(key, status="cancelled")
            return
        turn = self._turns.get(key)
        if turn is None or turn.finished:
            return
        if message.get("reason") == "call_ended":
            self._hung_up(key, turn)
            return
        opening = self._opening.pop(key, None)
        if opening is not None:  # its files are still being fetched: Hermes never sees it
            opening.cancel()
            self._turns.pop(key, None)
        await self._emit(turn, turn.finish("cancelled"))
        self._end_holds(key=key)
        if turn.surface == "text":
            self._drop_chat_approvals(key)
            self._take_choice(turn)
        if key in self._awaiting:  # Hermes already returned from it: nothing to stop
            self._awaiting.pop(key, None)
            self._turns.pop(key, None)
            self._started.discard(key)
            self._stopped.add(key)  # its late answer must not be spoken in the next turn
            return
        if key in self._started and self._current is turn:
            self._stopped.add(key)
            await self._stop_hermes(key)

    async def _stop_hermes(self, key: str) -> None:
        """Stops Hermes's current run the way the owner would, with `/stop`; Hermes's reply to it
        is not spoken."""
        stop_id = f"{key}#stop"
        self._own_ids.add(stop_id)
        logger.info("Twring: the owner cancelled %s; stopping Hermes", key)
        await self.handle_message(
            MessageEvent(
                text="/stop",
                message_type=MessageType.TEXT,
                source=self._owner_source(),
                message_id=stop_id,
                timestamp=datetime.datetime.now(),
            )
        )

    # ── Typed commands while Hermes works (`delivery: "control"` on user.turn) ────────────────

    async def _run_control(self, key: str, command: str, text: str) -> None:
        """`/stop`, `/approve`, `/deny` or `/status` typed while another turn runs: done at once and
        answered on its own turn. Hermes runs the first and last. The plugin gives the answers to
        requests itself: Hermes's own `/approve` takes the oldest one, and can allow more than once."""
        self._spawn(self._end_quiet_control(key))
        try:
            if not self._message_handler:
                await self._end_control(key, status="failed")
            elif command in ("approve", "deny"):
                await self._end_control(key, await self._answer_typed(key, command, text.split()[1:]))
            else:
                event = MessageEvent(
                    text=text.strip(),
                    message_type=MessageType.TEXT,
                    source=self._owner_source(),
                    message_id=key,
                    timestamp=datetime.datetime.now(),
                )
                await (self._run_stop(key, event) if command == "stop" else self.handle_message(event))
        except Exception as error:
            logger.warning("Twring: /%s failed (%s)", command, type(error).__name__)
            await self._end_control(key, status="failed")

    async def _end_control(self, key: str, text: str = "", status: str = "completed") -> bool:
        """Answers the command `key`, or ends it without words. False when it has ended already."""
        turn = self._controls.pop(key, None)
        if turn is None:
            return False
        await self._emit(turn, [*turn.text(no_em_dashes(text)), *turn.finish(status)])
        return True

    async def _end_quiet_control(self, key: str) -> None:
        await asyncio.sleep(CONTROL_REPLY_S)
        await self._end_control(key)

    def _work_before(self, channel: str) -> tuple[dict[str, TurnState], bool]:
        """What was going on when the owner typed the command that came on `channel` (its own one):
        the open typed turns, and whether Hermes has work to stop. The server starts the next message
        as soon as a turn ends, so one that came later is not what the owner meant."""
        typed = self._opened_as.get(channel, 0)  # 0: its channel is gone, and with it the command
        turns = {
            key: turn
            for key, turn in self._turns.items()
            if turn.surface == "text" and not turn.finished and turn.arrival < typed
        }
        current = self._current  # a call's work that went on after the hang-up, too
        with_hermes = (
            any(key not in self._opening for key in turns)
            or (current is not None and current.arrival < typed)
            # Work of Hermes's own in this chat, which came with no turn.
            or any(not t.done() and k not in self._turns and k not in self._control_ids for t, k in self._runs.items())
        )
        return turns, with_hermes

    async def _run_stop(self, key: str, event: MessageEvent) -> None:
        """Ends what was open as stopped, so none of its leftovers reach the phone, and has Hermes stop
        it. Hermes's line about it is the answer; with nothing left for it to do, the plugin's is."""
        turn = self._controls.get(key)
        if turn is None:
            return
        turns, with_hermes = self._work_before(turn.channel)
        if with_hermes:
            # Turns that come meanwhile wait, as during a `/new`: Hermes's `/stop` would take them along.
            async with self._reset_lock:
                if self._control_ids.get(key):
                    return  # the owner took it back meanwhile
                turns, with_hermes = self._work_before(turn.channel)  # an earlier `/stop` may have ended it
                if with_hermes:
                    if self._current is not None and self._current.arrival < self._opened_as.get(turn.channel, 0):
                        self._stopped.add(_turn_key(self._current.channel, self._current.turn_id))
                    await self._close_stopped(turns)
                    stopping = self._spawn(self.handle_message(event))
                    await asyncio.wait({stopping}, timeout=STOP_HOLD_S)
                    if stopping.done():
                        stopping.result()
                    return
        await self._close_stopped(turns)  # Hermes never got these
        await self._end_control(key, "Stopped." if turns else NOTHING_RUNS)

    async def _close_stopped(self, turns: dict[str, TurnState]) -> None:
        closing: list[tuple[TurnState, list[dict[str, Any]]]] = []
        for key, turn in turns.items():
            self._take_choice(turn)  # Hermes ends its own wait as it stops
            events = []
            for approval_id, (_, turn_key, waiting) in list(self._approvals.items()):
                if turn_key == key:  # not run: Hermes ends its own wait as it stops
                    self._approvals.pop(approval_id, None)
                    _answer(waiting, "deny")
                    events.append(
                        turn.event("approval.resolved", approval_id=approval_id, decision="deny", by="cancelled")
                    )
            closing.append((turn, [*events, *turn.finish("cancelled")]))
            self._end_holds(key=key)
            self._orphan_text.pop(key, None)
            opening = self._opening.pop(key, None)
            if opening is not None:
                opening.cancel()
                self._turns.pop(key, None)
                continue
            self._stopped.add(key)
            if key in self._awaiting:  # Hermes already returned from it
                self._awaiting.pop(key, None)
                self._turns.pop(key, None)
                self._started.discard(key)
        for turn, events in closing:
            await self._emit(turn, events)

    def _pending_with_hermes(self) -> list[str]:
        """The ids of the requests Hermes itself waits on in this chat, oldest first."""
        try:
            from tools.approval import list_gateway_approvals

            sessions = dict.fromkeys([self._session_key(), *(asked[0] for asked in self._in_words.values())])
            pending = [entry.get("request_id") for key in sessions for entry in list_gateway_approvals(key)]
        except Exception as error:
            logger.warning("Twring: could not list the waiting approvals (%s)", type(error).__name__)
            return []
        return [request_id for request_id in pending if isinstance(request_id, str)]

    def _was_read(self, shown: Optional[tuple[float, int]], opened: int) -> bool:
        """Whether the owner had a request in front of them when they typed the command whose channel
        opened as `opened`. One that is still going out was not read."""
        return shown is not None and shown[1] < opened and asyncio.get_running_loop().time() - shown[0] >= READ_S

    def _shown_now(self) -> tuple[float, int]:
        return asyncio.get_running_loop().time(), next(self._arrivals)

    async def _answer_typed(self, key: str, command: str, args: list[str]) -> str:
        """Answers the one request the owner can mean, by its id, and returns what to tell them. ""
        when its card already says it."""
        approve = command == "approve"
        turn = self._controls.get(key)
        opened = self._opened_as.get(turn.channel, 0) if turn is not None else 0
        if args and (approve or args[0].lower() in ("all", "session", "always")):
            return APPROVE_ALONE if approve else DENY_ALONE
        cards = [
            request_id
            for request_id, (_, turn_key, _) in self._approvals.items()
            if (asked := self._turns.get(turn_key)) is not None and asked.surface == "text" and not asked.finished
        ]
        pending = self._pending_with_hermes()
        for request_id in [known for known in self._in_words if known not in pending]:
            del self._in_words[request_id]
        words = [request_id for request_id in pending if request_id in self._in_words]
        waiting = [*cards, *words, *self._holds]
        if not waiting:
            return NOT_FROM_HERE if pending else NOTHING_WAITS
        if approve and len(waiting) > 1:
            first = "Answer the card with its buttons first." if len(words) < len(waiting) else (
                "Type /deny to say no to the oldest one first."
            )
            return SEVERAL_WAIT + first
        request_id = waiting[0]
        if request_id not in cards and request_id not in words:
            return USE_THE_BUTTONS  # a phone card: its answer is kept on Twring's server
        if approve and request_id in words and self._in_words[request_id][2] is None:
            return NOT_APPROVED_HERE  # the owner has not seen all of it; a no is always safe
        if approve and self._card_at.get(request_id, ()) is None:
            return SHOW_ALL_FIRST  # the chat does not show whether they read it; the phone does
        shown = self._in_words[request_id][2] if request_id in words else self._card_at.get(request_id)
        if approve and not self._was_read(shown, opened):
            return JUST_ASKED
        logger.info("Twring: /%s answers one waiting request", command)
        if request_id in cards:
            done = await self._settle_card(request_id, command)
        else:
            done = self._answer_in_words(self._in_words[request_id][0], request_id, command)
            if not done and request_id in self._pending_with_hermes():
                return NOT_APPROVED_HERE if approve else NOT_FROM_HERE  # Hermes refused, and still waits
            self._in_words.pop(request_id, None)
            self.resume_typing_for_chat(CHAT_ID)  # paused by Hermes while it asked
        if not done:
            return "That request had already ended" + (", so nothing was approved." if approve else ".")
        said = "" if request_id in cards else ("Approved, once." if approve else "Denied.")
        if args:
            said = "Denied. Your note was not passed on."
        return "Denied. Another request is still waiting." if len(waiting) > 1 else said

    def _answer_in_words(self, session_key: str, request_id: str, decision: str) -> bool:
        """Answers a request Hermes asked in its own words, as its own `/approve` would, but only that
        one and only once. False when it no longer waits, or Hermes does not let the owner answer it."""
        from gateway.approval_actor import answerable_request_ids
        from tools import approval

        choice = approval_choice(decision)
        allowed, _ = answerable_request_ids(
            session_key, OWNER_ID, request_id=request_id, extra=getattr(self.config, "extra", None), choice=choice
        )
        if request_id not in allowed:
            return False
        typed = getattr(approval, "approve_gateway_text_requests", None)  # not in Hermes 0.23.2
        if choice != "deny" and typed is not None:
            return bool(typed(session_key, choice, [request_id]))
        return bool(approval.resolve_gateway_approval(session_key, choice, request_id=request_id))

    def _asked_in_words(self, prompt: ExecApprovalPrompt) -> None:
        """Hermes will ask this one in its own words: remembered, so `/approve` can answer just it."""
        if not prompt.request_id:
            return
        while len(self._in_words) >= 64:
            del self._in_words[next(iter(self._in_words))]
        self._in_words[prompt.request_id] = [prompt.session_key, prompt.command, None]

    def _said_in_words(self, content: str) -> None:
        """One of Hermes's own approval messages is whole in the chat. Only a request whose whole
        command is in it can be approved from here: nobody approves what they cannot read."""
        for asked in self._in_words.values():
            if asked[2] is None and asked[1].strip() and asked[1] in content:
                asked[2] = self._shown_now()

    # ── A new conversation (`fresh_session` on channel.open) ──────────────────────────────────

    def _on_call(self, channel: str) -> bool:
        """A typed message names itself in `session.hello`, a call its call. A call until it is said."""
        return not self._call_ids.get(channel, "").startswith("msg_")

    def _hermes_busy(self, but: str = "") -> bool:
        """Whether Hermes has a turn of this chat (other than `but`), or work of its own in it. A run
        whose task ended without telling us is over."""
        if any(not task.done() for task in self._runs):
            return True
        return any(
            key in self._awaiting or not (turn.finished or key in self._started or key in self._joined)
            for key, turn in self._turns.items()
            if key != but and key not in self._opening
        )

    def _still_working(self) -> bool:
        """Whether Hermes really runs a turn now, asked as a channel opens, so it came on an earlier
        one: a call that has ended, or Hermes's own work in this chat. Twring holds the jobs a call left
        open until it is False (ADR-084), so it must never stick: a run counts only until its task
        ends, however it ends, and a turn Hermes returned from without an answer does not count."""
        # Hermes's own record too: it has the task before the run starts, and between two queued turns.
        runs = [*self._runs, *getattr(self, "_session_tasks", {}).values()]
        if any(not task.done() for task in runs):
            return True
        # Not with Hermes yet: its files are opening, or it is being handed over.
        return any(key in self._opening or key in self._handing.values() for key in self._turns)

    async def _start_fresh(self, channel: str) -> None:
        """Starts the new conversation the owner asked for, or leaves a note for Hermes to say that
        it could not start. One try: asked again, it is a new request."""
        note = None
        try:
            if not await self._try_fresh(channel):
                note = NOT_FRESH_BUSY_NOTE
                logger.warning("Twring: Hermes is still working; %s goes on in the old conversation", channel)
        except Exception as error:
            note = NOT_FRESH_NOTE
            logger.warning(
                "Twring: no new conversation (%s); %s goes on in the old one", type(error).__name__, channel
            )
        if note is not None and channel in self._channels:
            self._not_fresh[channel] = note

    async def _try_fresh(self, channel: str) -> bool:
        """Hermes runs one turn at a time in this chat and `/new` stops it, so work left from another
        call or message gets a moment to end. It is never stopped: False if it needs longer."""
        clock = asyncio.get_running_loop().time
        since = clock()
        while True:
            async with self._reset_lock:
                self._expire_awaiting()
                if not self._hermes_busy():
                    await self._reset_hermes(channel)
                    self._tasks_told.add(self._session_id() or "")  # it begins with today's instructions
                    logger.info("Twring: started a new conversation for %s", channel)
                    return True
            if clock() - since >= (FRESH_CALL_WAIT_S if self._on_call(channel) else FRESH_WAIT_S):
                return False
            await asyncio.sleep(0.1)

    async def _reset_hermes(self, channel: str) -> None:
        """Runs Hermes's own `/new`; raises when the chat is still in the old session."""
        if not self._message_handler or EphemeralReply is None:
            raise RuntimeError("this Hermes cannot start one")
        question = self._new_question()
        try:
            await self._change_session(channel)
        except Exception:
            if self._new_question() not in (None, question):
                # Hermes asked and got no answer: a later "yes" must not start one the owner forgot.
                from tools import slash_confirm

                slash_confirm.clear(self._session_key())
            raise

    def _new_question(self) -> Optional[str]:
        """The id of Hermes's open question before a `/new`, if there is one."""
        try:
            from tools import slash_confirm

            pending = slash_confirm.get_pending(self._session_key()) or {}
        except Exception:
            return None
        return pending.get("confirm_id") if pending.get("command") == "new" else None

    async def _change_session(self, channel: str) -> None:
        """Which session the chat is in changes in one step, near the end of `/new`; before it Hermes
        closes the old agent, which can be slow, and after it come only hooks and the notice."""
        clock = asyncio.get_running_loop().time
        before, since = self._session_id(), clock()

        def moved() -> bool:
            return before != "" and self._session_id() not in (before, None, "")

        box = FreshBox()
        run = self._spawn(self._run_new(channel, box))
        while not run.done():
            on_call = any(self._on_call(c) for c, session in self._channels.items() if session)
            if clock() - since >= (FRESH_CALL_RESET_S if on_call else FRESH_RESET_S):
                break
            await asyncio.wait({run}, timeout=0.1)
        if moved():
            return  # what is left of `/new`, if anything, runs on by itself
        if run.done():
            if before == "" and isinstance(box.reply, EphemeralReply):
                return  # its notice of a done `/new`, from a Hermes that does not say the session
            raise box.error or RuntimeError("Hermes did not start one")
        run.cancel()
        await asyncio.wait({run}, timeout=1)
        await asyncio.sleep(0.2)  # a change already being written cannot be cancelled: let it land
        if moved():
            return
        # Hermes was closing the old agent: the old session must not go on with it, but build its own.
        evict = getattr(getattr(self, "gateway_runner", None), "_evict_cached_agent", None)
        if callable(evict):
            with contextlib.suppress(Exception):
                evict(self._session_key())
        raise TimeoutError

    async def _run_new(self, channel: str, box: "FreshBox") -> None:
        """Given to the message handler itself, which returns the reply instead of sending it."""
        event = MessageEvent(
            text="/new",
            message_type=MessageType.TEXT,
            source=self._owner_source(),
            message_id=f"{channel}#new",
            timestamp=datetime.datetime.now(),
        )
        self._own_ids.add(event.message_id)
        _FRESH_BOX.set(box)  # seen by this task and what it starts
        try:
            reply = await self._message_handler(event)
            if box.reply is None:
                box.reply = reply
        except Exception as error:
            box.error = error
        finally:
            box.open = False

    async def send_slash_confirm(self, chat_id: str, title: str, message: str, session_key: str,
                                 confirm_id: str, metadata=None, **kwargs) -> SendResult:
        """Hermes asks before `/new` unless told not to. The owner already chose it in the app, so
        the plugin's own `/new` is confirmed here, once; any other question goes out as text."""
        box = _FRESH_BOX.get()
        if box is None or not box.open or title != "/new":
            return SendResult(success=False, error="Not supported")
        box.open = False
        from tools import slash_confirm

        box.reply = await slash_confirm.resolve(session_key, confirm_id, "once")
        return SendResult(success=True)

    async def _wait_for_reset(self) -> None:
        while self._reset_lock.locked():
            async with self._reset_lock:
                pass

    def _must_hold(self, channel: str) -> bool:
        """Whether a turn on `channel` waits: for a new conversation, or behind one that does."""
        return (
            channel in self._fresh
            or self._reset_lock.locked()
            or any(key in self._turns and self._turns[key].channel == channel for key in self._opening)
        )

    def _session_key(self) -> str:
        return self._event_session_key(MessageEvent(text="", source=self._owner_source()))

    def _session_id(self) -> Optional[str]:
        """Hermes's session for this chat: None before its first one, "" when Hermes does not say."""
        try:
            return self._session_store.peek_session_id(self._session_key())
        except Exception:
            return ""

    def _question_open(self) -> bool:
        """Whether Hermes waits for an answer it matches word for word: a choice it offered, a yes to
        a command, an approval. True when it does not say, so that no answer is ever changed."""
        try:
            from tools import clarify_gateway, slash_confirm
            from tools.approval import has_blocking_approval

            key = self._session_key()
            return bool(
                clarify_gateway.get_pending_for_session(key, include_choice_prompts=True)
                or slash_confirm.get_pending(key)
                or has_blocking_approval(key)
            )
        except Exception:
            return True

    def _needs_tasks_note(self) -> bool:
        """Whether this conversation began on a plugin without a work list, or without the jobs after
        a call, and was not told since this start. Hermes stores the instructions a session began with: one indexed read, once per
        session. Where they cannot be read, the session is told once."""
        session = self._session_id()
        if session is None or session in self._tasks_told:
            return False
        self._tasks_told.add(session)
        if session == "":
            return True
        try:
            prompt = (self._session_store._db.get_session(session) or {}).get("system_prompt")
        except Exception:
            return True
        return bool(prompt) and not ("twring_task" in prompt and AFTER_CALL_WORDS in prompt)

    def _owner_source(self):
        return self.build_source(chat_id=CHAT_ID, chat_name="Twring", chat_type="dm", user_id=OWNER_ID, user_name="Owner")

    async def _on_user_turn(self, channel: str, message: dict[str, Any]) -> None:
        turn_id = message.get("turn_id")
        text = message.get("text")
        if not isinstance(turn_id, str) or not isinstance(text, str):
            return
        key = _turn_key(channel, turn_id)
        if self._dedup.is_duplicate(key):
            return
        if message.get("delivery") == "control":
            control = control_command(message)
            logger.info("Twring: /%s typed while Hermes works, as %s", control or "(unknown)", turn_id)
            self._controls[key] = TurnState(channel, turn_id, "text")
            self._control_ids[key] = False
            while len(self._control_ids) > 200:
                del self._control_ids[next(iter(self._control_ids))]
            if control is None:  # not ours to take, and never part of the running turn
                await self._end_control(key, status="failed")
                return
            # On its own task: Hermes's `/stop` returns only once the run has ended.
            self._spawn(self._run_control(key, control, text))
            return
        if text.lower().split()[:1] == ["/refine"]:
            self._review_asked = True  # its result is that same note, and this time it is the answer
        surface = "text" if message.get("surface") == "text" else "call"
        turn = TurnState(channel, turn_id, surface)
        turn.arrival = next(self._arrivals)
        turn.came_at = asyncio.get_running_loop().time()
        turn.asked_on = self._call_ids.get(channel)
        turn.takes_detail = (
            surface == "text" and self._server_takes_detail and says(message.get("app_features"), APPROVAL_DETAIL)
        )
        turn.takes_choices = (
            surface == "text" and self._server_takes_choices and says(message.get("app_features"), CHOICES)
        )
        self._turns[key] = turn
        logger.info("Twring: %s turn %s on %s", surface, turn_id, channel)
        if not self._message_handler:
            await self._emit(turn, turn.finish("failed"))
            return
        if surface == "text":
            files, unreadable = parse_attachments(message.get("attachments"))
            command = text.lstrip().startswith("/")
            if files or unreadable or command or self._intakes or self._must_hold(channel):
                # On its own task: a download must not hold up pings, calls or a cancel on this link,
                # nor may a command Hermes runs at once and answers with a file (`/save`).
                self._start_intake(key, turn, text, files, unreadable)
                return
        elif self._must_hold(channel):
            self._start_intake(key, turn, text, [], 0)
            return
        await self._hand_to_hermes(key, turn, text)

    def _start_intake(self, key: str, turn: TurnState, text: str, files: list[TurnFile], unreadable: int) -> None:
        task = self._spawn(self._intake(key, turn, text, files, unreadable))
        self._intakes.add(task)
        self._opening[key] = task

        def ended(task: asyncio.Task) -> None:
            self._intakes.discard(task)
            if self._opening.pop(key, None) is not None:
                # Cut off by a disconnect: Hermes will never answer a turn it never got.
                self._turns.pop(key, None)
                self._orphan_text.pop(key, None)

        task.add_done_callback(ended)

    async def _intake(self, key: str, turn: TurnState, text: str, files: list[TurnFile], unreadable: int) -> None:
        """Fetches a typed turn's files, then gives Hermes the turn, after every turn typed before it.
        A turn on a channel that asked for a new conversation waits for that first."""
        media: dict[str, list] = {"media_urls": [], "media_types": [], "media_filenames": []}
        handed = False
        typed = turn.surface == "text"
        label = "Opening your files…" if files else "Working…"
        # On a call an early activity would tell Twring that Hermes acted on a turn it never saw.
        beat = asyncio.create_task(self._keep_turn_alive(turn, label, after=0 if typed else ACTIVITY_EVERY_S))
        try:
            fresh = self._fresh.get(turn.channel)
            if fresh is not None:
                await asyncio.wait({fresh})
            async with self._intake_lock if typed else contextlib.nullcontext():
                missing = await self._open_files(files, media)
                if unreadable:
                    count = "1 attached file" if unreadable == 1 else f"{unreadable} attached files"
                    missing.append(f"[Twring: {count} could not be opened.]")
                await self._wait_for_reset()
                if turn.finished:  # cancelled as the last file landed: Hermes must not start on it
                    raise asyncio.CancelledError
                self._opening.pop(key, None)  # from here a cancel stops Hermes, as for any turn
                handed = True
                beat.cancel()
                await self._hand_to_hermes(key, turn, "\n".join([text, *missing]), media)
        except asyncio.CancelledError:
            if not handed:
                for path in media["media_urls"]:
                    with contextlib.suppress(OSError):
                        os.unlink(path)
            raise
        except Exception as error:
            logger.warning("Twring: could not give Hermes turn %s (%s)", turn.turn_id, type(error).__name__)
            self._turns.pop(key, None)
            self._orphan_text.pop(key, None)
            await self._emit(turn, turn.finish("failed"))
        finally:
            beat.cancel()

    async def _open_files(self, files: list[TurnFile], media: dict[str, list]) -> list[str]:
        """Saves each file where Hermes keeps what people send it (Hermes deletes those after a day)
        and adds it to `media`; returns a line for each one that could not be opened."""
        clock = asyncio.get_running_loop().time
        give_up = clock() + OPEN_FILES_S
        missing: list[str] = []
        for file in files:
            try:
                path = await self._open_file(file, max(0.0, min(FILE_TIMEOUT_S, give_up - clock())))
            except Exception as error:  # one bad file never costs the owner the message or the others
                code = error.code if isinstance(error, FileRefused) else "failed"
                logger.info("Twring: a file could not be opened (%s, %s)", type(error).__name__, code)
                missing.append(not_opened_line(file.name, code))
                continue
            media["media_urls"].append(path)
            media["media_types"].append(file.mime_type)
            media["media_filenames"].append(clean_name(file.name))
        return missing

    async def _open_file(self, file: TurnFile, timeout_s: float) -> str:
        if self._http is None or self._server is None or cache_document_from_bytes_async is None:
            raise FileRefused("failed")
        data = await fetch_turn_file(self._http, self._server, file, timeout_s=timeout_s)
        if file.mime_type.startswith("image/"):
            return await cache_image_from_bytes_async(data, EXTS_BY_MIME[file.mime_type][0])
        return await cache_document_from_bytes_async(data, saved_name(file.name, file.mime_type))

    async def _keep_turn_alive(
        self, turn: TurnState, label: str, after: float = 0, kind: str = "working"
    ) -> None:
        """Twring gives up on a typed turn that says nothing for a minute, so one waiting for files
        to come or go says it is being worked on."""
        await asyncio.sleep(after)
        while not turn.finished and turn.channel in self._channels:
            await self._emit(turn, [turn.event("activity", label=label, kind=kind)])
            await asyncio.sleep(ACTIVITY_EVERY_S)

    async def _hand_to_hermes(
        self, key: str, turn: TurnState, text: str, media: Optional[dict[str, list]] = None
    ) -> None:
        if self._hermes_busy(but=key):
            turn.worked = True  # its answer may be about the work already going
        running = self._current
        if running is not None and not running.finished:
            # Hermes folds a message sent while it works into that run (its default busy mode).
            self._joined[key] = _turn_key(running.channel, running.turn_id)
            turn.worked = running.worked = True  # one run answers both: neither is only talk
            for request_id in list(self._on_phone_card):
                self._hold_open_turn(self._session_key(), request_id)  # that run may wait on a card
        source = self._owner_source()
        # Typed turns carry the tag so Hermes writes rather than speaks; a slash command such as
        # `/approve` reaches Hermes as typed, or the gateway would not see the command.
        tagged = turn.surface == "text" and not text.lstrip().startswith("/")
        body = f"{TEXT_TURN_TAG}\n{text}" if tagged else text
        if tagged and not self._files_noted and self._files_allowed():
            self._files_noted = True
            body = f"{body}\n{FILES_NOTE}"
        event = MessageEvent(
            text=body,
            message_type=MessageType.TEXT,
            source=source,
            message_id=key,
            timestamp=datetime.datetime.now(),
        )
        if coerce_plaintext_gateway_command is not None:
            coerce_plaintext_gateway_command(event)  # "restart gateway" is a command only word for word
        # Never on words Hermes may take whole: a command, or an answer to a question it has open.
        if not event.text.lstrip().startswith("/") and not self._question_open():
            # Told also while Hermes works: with no question open, it reads the words as they come.
            note = self._not_fresh.pop(turn.channel, None)
            if note is None and not self._hermes_busy(but=key) and self._needs_tasks_note():
                note = TASKS_NOTE
            if note is not None:
                event.text = f"{event.text}\n{note}"
        if media and media["media_urls"]:
            event.media_urls, event.media_types = media["media_urls"], media["media_types"]
            event.media_text_inlined = [False] * len(event.media_urls)
            if "media_filenames" in MessageEvent.__dataclass_fields__:  # not in older Hermes
                event.media_filenames = media["media_filenames"]
            first_is_image = event.media_types[0].startswith("image/")
            event.message_type = MessageType.PHOTO if first_is_image else MessageType.DOCUMENT
        task = asyncio.current_task()
        self._handing[task] = key
        try:
            await self.handle_message(event)
        finally:
            self._handing.pop(task, None)

    async def _on_approval_decision(self, message: dict[str, Any]) -> None:
        decision = "approve" if message.get("decision") == "approve" else "deny"
        await self._settle_card(str(message.get("approval_id") or ""), decision)

    async def _settle_card(self, approval_id: str, decision: str) -> bool:
        """Gives the owner's answer to the one request of this card and closes the card with what
        came of it. False when the request had ended already."""
        entry = self._approvals.pop(approval_id, None)
        self._card_at.pop(approval_id, None)
        if entry is None:
            return False
        session_key, turn_key, waiting = entry
        turn = self._turns.get(turn_key)
        if waiting is not None:
            # Asked for the phone-approval transport: it hands the choice to Hermes itself.
            try:
                waiting.set_result(decision)
                resolved = True
            except concurrent.futures.InvalidStateError:
                # The wait ran out first. A chat keeps its card, which must not go on saying Allowed;
                # a call's card is gone with the tap, so nothing is said there.
                if turn is None or turn.surface != "text":
                    return False
                resolved = False
        else:
            resolved = self._answer_hermes(session_key, approval_id, decision)
        if turn is not None and not turn.finished:
            by = "owner" if resolved else "timeout"
            final = decision if resolved else "deny"
            if turn.surface == "text":
                self.resume_typing_for_chat(CHAT_ID)  # paused by Hermes while it asked
            await self._emit(turn, [turn.event("approval.resolved", approval_id=approval_id, decision=final, by=by)])
        return resolved

    def _answer_hermes(self, session_key: str, approval_id: str, decision: str) -> bool:
        """Answers an approval Hermes itself waits on; False when it no longer does."""
        from tools.approval import resolve_gateway_approval_card

        return bool(
            resolve_gateway_approval_card(
                session_key,
                approval_choice(decision),
                approval_id,
                actor_id=OWNER_ID,
                extra=getattr(self.config, "extra", None),
            )
        )

    async def _on_choice_answer(self, channel: str, message: dict[str, Any]) -> None:
        """Gives Hermes the owner's answer to the card it waits on, in the form its own chat gives one."""
        choice = self._choice_named(channel, message)
        if choice is None:
            return
        ids, other = message.get("option_ids"), message.get("other")
        picked = [choice.labels[one] for one in ids if one in choice.labels] if isinstance(ids, list) else []
        if picked:
            multiple = bool(getattr(choice.entry, "multi_select", False))
            answer = json.dumps(picked, ensure_ascii=False) if multiple else picked[0]
        elif isinstance(other, str) and other.strip():
            answer = _own_words(other.strip())
        else:
            return
        self._choice = None
        answered = _answer_clarify(choice.choice_id, answer)
        logger.info("Twring: a question was answered on the phone (%s)", "taken" if answered else "too late")
        await self._close_choice(choice, "answered" if answered else "expired")

    async def _on_choice_cancel(self, channel: str, message: dict[str, Any]) -> None:
        """The card can no longer be answered (its time ran out, or the owner wrote something else):
        Hermes goes on without an answer rather than wait for one nobody can give."""
        choice = self._choice_named(channel, message)
        if choice is not None:
            self._choice = None
            _answer_clarify(choice.choice_id, "")
            self.resume_typing_for_chat(CHAT_ID)

    def _choice_named(self, channel: str, message: dict[str, Any]) -> Optional[Choice]:
        choice = self._choice
        named = (channel, message.get("turn_id"), message.get("choice_id"))
        if choice is None or named != (choice.turn.channel, choice.turn.turn_id, choice.choice_id):
            return None
        return choice

    def _take_choice(self, turn: TurnState) -> None:
        if self._choice is not None and self._choice.turn is turn:
            self._choice = None

    async def _close_choice(self, choice: Choice, outcome: str) -> None:
        self.resume_typing_for_chat(CHAT_ID)  # paused by Hermes while it asked
        if not choice.turn.finished:
            await self._emit(
                choice.turn, [choice.turn.event("choice.resolved", choice_id=choice.choice_id, outcome=outcome)]
            )

    # ── Hermes → Twring ───────────────────────────────────────────────────────────────────────

    def _turn_for(self, event: Optional[MessageEvent] = None) -> Optional[TurnState]:
        if event is not None and event.message_id in self._turns:
            return self._turns[event.message_id]
        current = self._current
        if current is not None and _turn_key(current.channel, current.turn_id) in self._stopped:
            return None  # Hermes is winding down a run the owner stopped: nothing more is said
        if current is not None and not current.finished:
            return current
        self._expire_awaiting()
        for key in self._awaiting:  # Hermes's next reply is the answer it still owes, oldest first
            owed = self._turns.get(key)
            if owed is not None and not owed.finished:
                return owed
        # A turn whose files are still opening is not with Hermes: nothing it says now answers it.
        open_turns = [t for key, t in self._turns.items() if not t.finished and key not in self._opening]
        return open_turns[-1] if open_turns else None

    def _joined_live(self, run: str, *, folded: bool = False) -> Optional[TurnState]:
        """The newest open turn that Hermes got while it worked on `run`: when the call of `run` has
        ended, the owner waits there for what it brings. None when nobody waits. `folded` leaves out
        a turn Hermes kept for a run of its own."""
        for key, joined_to in reversed(self._joined.items()):
            turn = self._turns.get(key)
            if joined_to != run or key in self._started or turn is None or turn.finished:
                continue
            if folded and self._runs_next(key):
                continue
            if key not in self._orphan_text and turn.channel in self._channels:
                return turn
        return None

    def _open_turn(self) -> Optional[TurnState]:
        """The turn on which the owner can be told something about Hermes's run now."""
        turn = self._turn_for()
        if turn is None or turn.finished:
            return None
        key = _turn_key(turn.channel, turn.turn_id)
        return self._joined_live(key) if key in self._orphan_text else turn

    def _runs_next(self, key: str) -> bool:
        """Whether Hermes kept the turn `key` for a run of its own, not folded it into the one that ends.
        It keeps the next one on the adapter and those behind it in the runner's queue."""
        session_key = self._session_key()
        waiting = [getattr(self, "_pending_messages", {}).get(session_key)]
        try:
            waiting += self.gateway_runner._overflow_queue(session_key) or []
        except Exception as error:  # Hermes's own part, not in every version
            logger.debug("Twring: could not read Hermes's queue (%s)", type(error).__name__)
        return any(getattr(event, "message_id", None) == key for event in waiting)

    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def _keep_awaiting_alive(self, key: str, turn: TurnState) -> None:
        """Twring ends a turn that stays quiet for 30 s; while one waits for Hermes's late answer,
        it says Hermes is working."""
        while key in self._awaiting and not turn.finished and turn.channel in self._channels:
            await self._emit(turn, [turn.event("activity", label="Working…", kind="working")])
            await asyncio.sleep(ACTIVITY_EVERY_S)

    def _expire_awaiting(self) -> None:
        """A turn Hermes returned from without ever answering is given up after AWAIT_ANSWER_S, so
        it cannot capture an unrelated later message."""
        now = asyncio.get_running_loop().time()
        for key, since in list(self._awaiting.items()):
            if now - since > AWAIT_ANSWER_S:
                self._awaiting.pop(key, None)
                turn = self._turns.pop(key, None)
                self._orphan_text.pop(key, None)
                self._unsure.pop(key, None)
                self._started.discard(key)
                if turn is not None and not turn.finished and turn.channel in self._channels:
                    self._spawn(self._emit(turn, turn.finish("failed")))

    def _is_note(self, reply_to: Optional[str], metadata: Optional[dict] = None) -> bool:
        """Hermes anchors its own notes to the message they are about: its reply to the plugin's
        `/stop`, leftovers of a stopped run, and busy notes ("Redirected current run...") about a
        message it has not started. None of them is an answer to speak or post."""
        if not reply_to:
            return False
        if reply_to in self._own_ids or reply_to in self._stopped:
            return True
        if reply_to in self._joined and (metadata or {}).get("notify") is True:
            return False  # Hermes marks an answer so, and gives a run's to the message folded into it
        return reply_to in self._turns and reply_to not in self._started

    async def on_processing_start(self, event: MessageEvent) -> None:
        key = event.message_id or ""
        # Hermes runs a turn, and sends the files of its answer, in the task that calls this.
        self._runs[asyncio.current_task()] = key
        turn = self._turns.get(key)
        logger.info("Twring: Hermes started on %s (known turn: %s)", event.message_id, turn is not None)
        if turn is None:
            return
        self._started.add(key)
        self._current = turn
        # The first "Working" activity waits until the turn has run ACTIVITY_EVERY_S: an early one
        # tells Twring that Hermes acted on a turn the owner may only have paused in.
        self._last_activity.setdefault(key, asyncio.get_running_loop().time())
        if turn.finished and key not in self._orphan_text:
            # Twring cancelled this turn before Hermes reached it: run nothing for it.
            self._stopped.add(key)
            self._spawn(self._stop_hermes(key))

    async def on_processing_complete(self, event: MessageEvent, outcome: ProcessingOutcome) -> None:
        key = event.message_id or ""
        self._runs.pop(asyncio.current_task(), None)
        turn = self._turns.get(key)
        logger.info("Twring: Hermes finished %s (%s, known turn: %s)", event.message_id, outcome, turn is not None)
        if turn is None:
            await self._end_control(key)  # a command that came just after the run it was about
            return
        if self._current is turn:
            self._current = None
        if (
            outcome == ProcessingOutcome.SUCCESS
            and not turn.finished
            and not turn.answered
            and key not in self._awaiting
            # An answer that came after the owner hung up, or after the link dropped, is kept here:
            # it is posted below, not waited for.
            and not self._orphan_text.get(key)
        ):
            # Busy with other work, Hermes took the turn and returned at once; its answer follows
            # as its own message. The turn stays open so that answer is spoken, not posted.
            turn.worked = True  # the other work may be what answers it
            self._awaiting[key] = asyncio.get_running_loop().time()
            self._spawn(self._keep_awaiting_alive(key, turn))
            logger.info("Twring: %s has no answer yet; keeping it open for Hermes's reply", key)
            if key in self._orphan_text:  # an answer that still comes goes to the chat: a caller is told
                await self._close_joined(key, "failed")
            return
        self._turns.pop(key, None)
        self._awaiting.pop(key, None)
        self._last_activity.pop(key, None)
        self._started.discard(key)
        self._joined.pop(key, None)
        status = {ProcessingOutcome.SUCCESS: "completed", ProcessingOutcome.CANCELLED: "cancelled"}.get(outcome, "failed")
        await self._end_run(key, turn, status)
        self._forget_old_notes()

    async def _end_run(self, key: str, turn: TurnState, status: str) -> Optional[Posted]:
        """Ends the turn of a run that is over, and the turns folded into it. An answer whose own call
        has ended goes to the open turn that joined it, else to the chat: that message is returned."""
        posted, answered = None, turn
        if key in self._orphan_text:
            live = self._joined_live(key, folded=True)
            text = self._orphan_text.pop(key)
            if live is not None and await self._answer_joined(live, key, turn, text, status):
                text, answered = "", live
            if text.strip() and status == "completed":
                # A model that failed for good comes as an ordinary reply ("The model provider failed..."):
                # a message, never a ring.
                posted = (await self._post_kept(key, turn, text, may_ring=key not in self._failed))[0]
            elif text.strip() and status == "failed" and turn.surface == "call":
                # What the work had brought before it failed. Hermes tells the owner itself that it
                # failed, in a message of its own right after this.
                posted = (await self._post_kept(key, turn, text, may_ring=False))[0]
            self._unsure.pop(key, None)
        else:
            await self._emit(turn, turn.finish(status))
        self._failed.discard(key)
        in_chat = posted is not None or turn.posted or (answered.surface == "text" and answered.answered)
        heard_on = answered.channel if answered.surface == "call" and answered.answered else None
        await self._close_joined(key, status, in_chat=in_chat, heard_on=heard_on)
        return posted

    async def _answer_joined(self, live: TurnState, key: str, run: TurnState, text: str, status: str) -> bool:
        """The run `key` has ended, its own call long over, and the owner waits on `live` for what it
        found: said there, not posted. False when it did not get there. A run that brought nothing
        ends the turn as failed, so the owner is told. The mark that ends a call was for the old one."""
        logger.info("Twring: answer of %d chars for %s goes to %s, which joined it", len(text), run.turn_id, live.turn_id)
        said = _HANGUP_MARK.sub("", text).strip()
        if status == "completed" and not said and run.posted:
            said = IN_THE_CHAT
        if key in self._stopped:
            said, status = "", "cancelled"
        elif status != "completed" or not said:
            status = "failed"
        return await self._emit(live, [*live.text(said), *live.finish(status)])

    async def _close_joined(
        self, key: str, status: str, *, in_chat: bool = False, heard_on: Optional[str] = None
    ) -> None:
        """Messages Hermes folded into the run that just ended were answered by it; Hermes never
        starts them on their own, so Twring would otherwise wait on them. A caller who did not hear
        the answer on their own call (`heard_on`) is told where it is, or that none came."""
        for joined, run in list(self._joined.items()):
            if run != key or joined in self._started or self._runs_next(joined):
                continue
            self._joined.pop(joined, None)
            self._orphan_text.pop(joined, None)
            self._last_activity.pop(joined, None)
            turn = self._turns.pop(joined, None)
            if turn is None or turn.finished:
                continue
            said, ends = "", status
            if turn.surface == "call" and turn.channel != heard_on and key not in self._stopped:
                said = IN_THE_CHAT if status == "completed" and in_chat else ""
                ends = "completed" if said else "failed"
            await self._emit(turn, [*turn.text(said), *turn.finish(ends)])

    async def _answer_command(self, key: str, content: str) -> None:
        """What Hermes said to a command while it works on something else: the whole answer to that
        command's turn, and no part of the other work's. Nobody waits for it once that turn is closed."""
        self._joined.pop(key, None)
        self._orphan_text.pop(key, None)
        self._last_activity.pop(key, None)
        turn = self._turns.pop(key, None)
        if turn is not None and not turn.finished:
            await self._emit(turn, [*turn.text(turn.reply.final(content)), *turn.finish("completed")])

    def _forget_old_notes(self) -> None:
        """Keeps the note filters small over a long-running gateway. A late note about a forgotten
        id is posted to the chat, never spoken, so forgetting can cost a stray message at most."""
        if len(self._own_ids) > 200:
            self._own_ids.clear()
        if len(self._stopped) > 200:
            self._stopped.clear()
        self._failed.intersection_update(self._turns)

    async def _deliver_text(self, turn: TurnState, delta: str) -> bool:
        """Whether `delta` went out on the turn, not kept for later."""
        if not delta:
            return False
        key = _turn_key(turn.channel, turn.turn_id)
        if key in self._orphan_text or turn.channel not in self._channels:
            self._orphan_text[key] = self._orphan_text.get(key, "") + delta
            return False
        return await self._emit(turn, turn.text(delta))

    def _is_parting(self, turn: TurnState, text: str) -> bool:
        """Whether an answer after the hang-up only ends the talk ("Fair enough, no rush."): a
        message in the chat, not worth a ring. Anything Hermes worked on, that the caller had long
        waited for, or that is not certain, rings."""
        if turn.hung_up_at is None:
            return False
        after = asyncio.get_running_loop().time() - turn.hung_up_at
        size = len(text.strip())
        worked = turn.worked or turn.waited
        parting = _TOOL_HOOKS and not worked and after < PARTING_S and size < PARTING_CHARS
        logger.info(
            "Twring: answer of %d chars %.1f s after the hang-up (worked: %s): %s",
            size, after, worked, "message" if parting else "may ring",
        )
        return parting

    async def _post_kept(
        self, key: str, turn: TurnState, kept: str, *, may_ring: bool = True
    ) -> tuple[Optional[Posted], str]:
        """Posts reply text kept for the turn `key`; returns the message and the text still to post
        (all of `kept`, or what follows the part Twring confirmed). Text whose first try got no
        answer goes again under its own idempotency key, apart from what was added since, so the
        owner never reads it twice."""
        rings = may_ring and turn.surface == "call" and not self._is_parting(turn, kept)
        origin = "call_turn" if rings else "text_turn"
        start, sent_as, origin = self._unsure.pop(key, None) or (kept, uuid.uuid4().hex, origin)
        if not may_ring:
            origin = "text_turn"  # also for words an earlier try, sent while the work went on, may not have brought
        posted = await self._post_result(turn, start.strip(), sent_as, origin)
        if posted is None:
            self._unsure[key] = (start, sent_as, origin)
            return None, kept
        rest = kept[len(start):]
        if not rest.strip():
            return posted, ""
        # The start may have rung already: what follows it is a notification, never a second ring.
        self._unsure[key] = (rest, uuid.uuid4().hex, "text_turn")
        return await self._post_kept(key, turn, rest)

    async def _post_result(self, turn: TurnState, text: str, key: str, origin: str) -> Optional[Posted]:
        """A reply finished after its call hung up: Twring saves it in the chat and, for the origin
        `call_turn`, may ring with it.
        None when it could not be saved, or Twring's answer never came."""
        if self._http is None or self._server is None:
            return None
        # Asked twice, so one dropped connection never loses the answer; the same key keeps it one message.
        for last in (False, True):
            try:
                return await post_chat_message(
                    self._http,
                    self._server,
                    self._token,
                    text,
                    origin=origin,
                    turn_id=turn.turn_id,
                    idempotency_key=key,
                    exact=True,  # its em dashes went when it was kept, all but those of a request for an OK
                )
            except LinkError as error:
                if last:
                    logger.warning("Twring: could not save a reply in the chat: %s", error)
        return None

    def supports_draft_streaming(self, chat_type=None, metadata=None, chat_id=None) -> bool:
        return True

    async def send_draft(self, chat_id: str, draft_id: int, content: str, metadata=None) -> SendResult:
        turn = self._turn_for()
        if turn is None or turn.finished:
            return SendResult(success=False, error="No Twring turn is waiting for this draft")
        await self._deliver_text(turn, turn.reply.draft(draft_id, content))
        return SendResult(success=True)

    async def send(self, chat_id: str, content: str, reply_to: Optional[str] = None, metadata=None) -> SendResult:
        current = self._current
        winding_down = current is not None and _turn_key(current.channel, current.turn_id) in self._stopped
        if (metadata or {}).get("job_id"):
            # A scheduled job's result is its own chat message, and it rings; never part of a turn.
            return await self._deliver_proactive(content, metadata)
        if reply_to in self._control_ids:
            if await self._end_control(reply_to, content):
                return SendResult(success=True, message_id=f"{reply_to}-m")
            if self._control_ids[reply_to]:  # the owner no longer wants it
                return SendResult(success=True, message_id=f"{reply_to}-note")
            return await self._deliver_proactive(content)  # too late for its turn
        if _REVIEW_NOTE.match(content or ""):
            # After any turn, unasked: on a phone it would be one more message, or part of the next answer.
            if not self._review_asked:
                logger.info("Twring: kept Hermes's note about its own memory off the phone")
                return SendResult(success=True, message_id=f"{reply_to or 'review'}-note")
            self._review_asked = False
        if (
            reply_to
            and self._handing.get(asyncio.current_task()) == reply_to
            and (metadata or {}).get("notify") is True
        ):
            await self._answer_command(reply_to, content)
            return SendResult(success=True, message_id=f"{reply_to}-m")
        if self._is_note(reply_to, metadata) or winding_down:
            logger.info("Twring: kept Hermes's note of %d chars about %s off the phone", len(content), reply_to)
            return SendResult(success=True, message_id=f"{reply_to}-note")
        asks = bool(self._in_words) and bool((metadata or {}).get("is_approval_prompt"))
        turn = self._turn_for()
        logger.info("Twring: reply of %d chars for %s", len(content), turn.turn_id if turn else "no open turn")
        if turn is not None and not turn.finished:
            delta = turn.reply.final(content, exact=bool((metadata or {}).get("is_approval_prompt")))
            sent = await self._deliver_text(turn, delta)
            key = _turn_key(turn.channel, turn.turn_id)
            if asks and sent and turn.surface == "text" and turn.written <= MAX_KEPT_REPLY:
                self._said_in_words(delta)
            # Twring saves a turn's reply itself and never tells this computer its id.
            message_id: Optional[str] = f"{turn.turn_id}-m"
            if key in self._awaiting:
                # The answer Hermes owed a turn it had returned from: that turn is now complete.
                self._awaiting.pop(key, None)
                self._turns.pop(key, None)
                self._started.discard(key)
                gone = key in self._orphan_text  # the call hung up meanwhile: the answer goes to the chat
                posted = await self._end_run(key, turn, "completed")
                if gone:
                    message_id = posted.message_id if posted is not None else None
            return SendResult(success=True, message_id=message_id)
        return await self._deliver_proactive(content, metadata)

    async def send_or_update_status(
        self, chat_id: str, status_key: str, content: str, metadata: Optional[dict] = None
    ) -> SendResult:
        """Hermes's notes about its own running ("Waiting for network...", "Retry recovered..."), which it
        sends here when an adapter has this method, else as ordinary text. Never part of an answer: one
        was the first thing a caller heard when Hermes rang back with a result. A warning (the key ends in
        the kind, `...:warn`), such as a conversation too long to go on, is a quiet message in the chat."""
        if str(status_key or "").rsplit(":", 1)[-1] == "warn":
            return await self._deliver_proactive(content)
        logger.info("Twring: kept Hermes's status note of %d chars off the phone", len(content or ""))
        logger.debug("Twring: that status note: %s", content)
        return SendResult(success=True)

    async def _deliver_proactive(self, content: str, metadata: Optional[dict] = None) -> SendResult:
        """Text with no call or chat turn waiting: post it to the Twring chat. Only a scheduled job's
        result (Hermes marks it with `job_id`, and `notify` not off) also rings the phone with its
        first sentence; gateway notices such as a restart arrive as a quiet chat message."""
        if self._http is None or self._server is None:
            return SendResult(success=False, error="Twring is not connected")
        meta = metadata or {}
        ring = self._ring_on_delivery and bool(meta.get("job_id")) and meta.get("notify", True) is not False
        exact = bool(meta.get("is_approval_prompt"))
        result = await deliver(self._http, self._server, self._token, content, ring=ring, exact=exact)
        if not result.get("success"):
            return SendResult(success=False, error=str(result.get("error", "Twring refused the message")))
        return SendResult(success=True, message_id=result.get("message_id"))

    # ── Files Hermes sends ────────────────────────────────────────────────────────────────────

    async def send_image_file(self, chat_id: str, image_path: str, caption: Optional[str] = None,
                              reply_to: Optional[str] = None, metadata=None, **kwargs) -> SendResult:
        return await self._send_files([image_path], caption)

    async def send_document(self, chat_id: str, file_path: str, caption: Optional[str] = None,
                            file_name: Optional[str] = None, reply_to: Optional[str] = None,
                            metadata=None, **kwargs) -> SendResult:
        return await self._send_files([file_path], caption, file_name=file_name)

    async def send_video(self, chat_id: str, video_path: str, caption: Optional[str] = None,
                         reply_to: Optional[str] = None, metadata=None, **kwargs) -> SendResult:
        """Twring carries no video or audio: refused like any other type, never reported as sent."""
        return await self._send_files([video_path], caption)

    async def send_voice(self, chat_id: str, audio_path: str, caption: Optional[str] = None,
                         reply_to: Optional[str] = None, metadata=None, **kwargs) -> SendResult:
        if os.path.basename(audio_path).startswith("tts_reply_"):
            # Hermes's `/voice` setting reads every reply aloud into a file nobody asked for: the
            # words are in the chat already, so a line about it each time would only be noise.
            return SendResult(success=False, error="Twring has no use for spoken copies of replies")
        return await self._send_files([audio_path], caption)

    async def send_multiple_images(self, chat_id: str, images: list[tuple[str, str]], metadata=None,
                                   human_delay: float = 0.0) -> SendResult:
        """Images on this computer go together; ones on the web stay links, as Hermes sends them."""
        local = [(url2pathname(url[len("file://"):]), alt) for url, alt in images if url.startswith("file://")]
        links = [(url, alt) for url, alt in images if not url.startswith("file://")]
        if not local:
            return await super().send_multiple_images(chat_id, links, metadata, human_delay)
        caption = "\n".join(alt for _, alt in local if alt)
        result = await self._send_files([path for path, _ in local], caption)
        if links:
            linked = await super().send_multiple_images(chat_id, links, metadata, human_delay)
            result = result if result.success else linked
        return result

    async def _notify_media_delivery_failure(self, *args, **kwargs) -> None:
        """Hermes's own notice about a file that failed: `_send_files` has already told the owner."""

    def _open_chat_turn(self, key: str) -> Optional[TurnState]:
        """The typed turn `key` while its reply can still take a file; a call has no place for one."""
        turn = self._turns.get(key)
        if turn is None or turn.finished or turn.surface != "text":
            return None
        return None if key in self._orphan_text or turn.channel not in self._channels else turn

    async def _send_files(self, paths: list[str], caption: Optional[str] = None, *,
                          file_name: Optional[str] = None) -> SendResult:
        """Sends files to the owner: on the typed turn whose own run sends them, else as their own
        chat message (a call, after a hang-up, a scheduled job, a sixth file). The owner is told in
        words, once, about each file that could not go."""
        if self._http is None or self._server is None:
            return SendResult(success=False, error="Twring is not connected")
        self._mark_worked()
        key = self._runs.get(asyncio.current_task(), "")
        stopped = SendResult(success=False, error="The owner stopped this turn")
        if self._was_stopped(key):
            return stopped
        allowed = self._files_allowed()
        turn = self._open_chat_turn(key)
        beat = self._spawn(self._keep_turn_alive(turn, "Sending a file…")) if turn is not None and allowed else None
        delivery = uuid.uuid4()
        try:
            files, missing = await upload_files(
                self._http, self._server, self._token, paths, allowed=allowed, delivery=delivery, name=file_name
            )
        finally:
            if beat is not None:
                beat.cancel()
        words, sent, message_id = no_em_dashes(caption or ""), 0, None
        # The turn may have been stopped, hung up or dropped during the upload: look again.
        turn = self._open_chat_turn(key)
        if turn is not None:
            if words and files and await self._emit(turn, turn.paragraph(words)):
                words = ""
            while files and turn.files < MAX_FILES and self._open_chat_turn(key) is turn:
                if not await self._emit(turn, [turn.file(files[0].name, files[0].mime_type, files[0].id)]):
                    break
                files.pop(0)
                sent, message_id = sent + 1, f"{turn.turn_id}-m"
        if self._was_stopped(key):
            return SendResult(success=True, message_id=message_id) if sent else stopped
        if files:
            posted, lost = await self._post_files(key, words, files, delivery)
            if posted is not None:
                words, sent, message_id = "", sent + len(files) - len(lost), message_id or posted.message_id
            missing += [not_sent_line(file.name, "failed") for file in lost]
        told = missing
        if not allowed:  # Hermes sends an answer's or a job's files one by one: said once for all of them
            now = asyncio.get_running_loop().time()
            if (self._files_off_told == key) if key else (now - self._files_off_at < FILES_OFF_AGAIN_S):
                told = []
            else:
                self._files_off_told, self._files_off_at = key, now
        note = "\n\n".join(part for part in (words, "\n".join(told)) if part)
        if note:
            await self._tell_owner(key, note)
        return SendResult(success=sent > 0, message_id=message_id, error=None if sent else " ".join(missing))

    def _files_allowed(self) -> bool:
        """The owner's choice in the profile this adapter was made for, whoever calls now."""
        return self._profile.copy().run(files_allowed)

    def _was_stopped(self, key: str) -> bool:
        """The owner stopped the turn `key`: nothing more of its run reaches them."""
        turn = self._turns.get(key)
        return key in self._stopped or (turn is not None and turn.finished)

    async def _post_files(
        self, key: str, text: str, files: list[SentFile], delivery: uuid.UUID
    ) -> tuple[Optional[Posted], list[SentFile]]:
        """Posts files as their own chat message, after the words Hermes wrote before them; returns
        the message (None when nothing was posted) and the files that did not get there."""
        turn = self._turns.get(key)
        said = self._orphan_text.get(key, "")
        if turn is not None and said.strip() and self._joined_live(key) is None:
            # The call or link is gone and this answer waits for its run to end: it goes first.
            self._orphan_text[key] = ""
            posted, left = await self._post_kept(key, turn, said)
            if posted is None:
                self._orphan_text[key] = left + self._orphan_text[key]
                return None, files
            turn.posted = True
        try:
            posted, lost = await post_files(self._http, self._server, self._token, text, files, delivery=delivery)
        except LinkError as error:
            logger.warning("Twring: could not post a file in the chat: %s", error)
            return None, files
        if turn is not None:
            turn.posted = True
        return posted, lost

    async def _tell_owner(self, key: str, note: str) -> None:
        """Words about files, for the owner to read: on the open typed turn, else in the chat."""
        turn = self._open_chat_turn(key)
        if turn is not None and await self._emit(turn, turn.paragraph(note)):
            return
        if self._orphan_text.get(key) and self._joined_live(key) is None:  # to be posted: the note goes with it
            self._orphan_text[key] += "\n\n" + note
            return
        try:
            await post_chat_message(self._http, self._server, self._token, note)
        except LinkError as error:
            logger.warning("Twring: could not tell the owner about a file: %s", error)
            return
        turn = self._turns.get(key)
        if turn is not None:
            turn.posted = True

    async def edit_message(self, chat_id: str, message_id: str, content: str, *args, **kwargs) -> SendResult:
        return SendResult(success=False, error="Twring does not edit sent messages")

    async def send_typing(self, chat_id: str, metadata=None) -> None:
        """Hermes's typing heartbeat keeps Twring's turn alive and the phone showing 'working'."""
        turn = self._open_turn()
        if turn is None:
            return
        key = _turn_key(turn.channel, turn.turn_id)
        if any(held is turn for held, _ in self._holds.values()):
            return  # it says it waits for the owner's OK, which "Working…" would hide
        await self._say_working(key, turn)
        waiting = self._joined_live(key)
        if waiting is not None and waiting.surface == "call":  # a caller who waits for this same work
            await self._say_working(_turn_key(waiting.channel, waiting.turn_id), waiting)

    async def _say_working(self, key: str, turn: TurnState) -> None:
        now = asyncio.get_running_loop().time()
        if key not in self._last_activity:  # Hermes's start was not seen: the clock starts now
            self._last_activity[key] = now
            return
        if now - self._last_activity[key] < ACTIVITY_EVERY_S:
            return
        self._last_activity[key] = now
        await self._emit(turn, [turn.event("activity", label="Working…", kind="working")])

    # ── Hermes tool hooks (run on this loop, queued by _on_pre_tool_call / _on_post_tool_call) ──

    def _running_turn(self) -> Optional[TurnState]:
        """The Twring turn Hermes is working on now, or None."""
        turn = self._current
        if turn is None or turn.finished:
            return None
        key = _turn_key(turn.channel, turn.turn_id)
        if key not in self._started or key in self._orphan_text or key in self._stopped:
            return None
        return turn

    def _asked_on(self, token: str) -> Optional[str]:
        """The call or typed message the calling tool thread works for (see twring_calls.Finder).
        None unless it is certain: a task on the wrong call is worse than one on no call."""
        key = _running_message_id() if token == self._token else None
        turns = dict(self._turns)  # copied in one step: the loop may change it meanwhile
        turn = turns.get(key or "")
        if turn is None or key not in self._started:
            return None  # another platform, or work that outlived the turn it began on
        for other_key, other in turns.items():
            # Hermes may have folded this one into the same run: either could have asked.
            if other.asked_on != turn.asked_on and other_key not in self._opening:
                return None
        return turn.asked_on

    def _mark_worked(self) -> None:
        """Every open turn may be the one Hermes is doing this for: an answer to it is a result."""
        for turn in self._turns.values():
            turn.worked = True

    def _tool_started(self, call_id: str, name: str) -> None:
        # Hooks are global across Hermes's platforms, so a tool run for another chat may be reported
        # on this call. That is the safe direction: Twring then never merges this turn with the next,
        # and an answer after the hang-up rings.
        self._mark_worked()
        turn = self._running_turn()
        if turn is None:
            return
        tool_key = call_id or f"name:{name}"
        twring_id = call_id if call_id and len(call_id) <= MAX_TOOL_ID_CHARS else f"tool-{uuid.uuid4().hex}"
        self._tool_calls[tool_key] = (turn, twring_id)
        event = turn.event("tool.start", tool_call_id=twring_id, tool_name=tool_name(name), display_label="Working…")
        self._spawn(self._emit(turn, [event]))

    def _run_failed(self, key: str) -> None:
        if key in self._turns:
            self._failed.add(key)

    def _tool_ended(self, call_id: str, name: str, status: Any) -> None:
        entry = self._tool_calls.pop(call_id or f"name:{name}", None)
        if entry is None:
            return
        turn, twring_id = entry
        if turn.finished:
            return
        event = turn.event("tool.end", tool_call_id=twring_id, status=tool_status(status))
        self._spawn(self._emit(turn, [event]))

    def format_tool_event(self, event: Any, *, mode: str = "all", preview_max_len: int = 40) -> Optional[str]:
        """Tool progress is not spoken on a call; the typing heartbeat shows Hermes is working."""
        return None

    async def _send_exec_approval_prompt(self, prompt: ExecApprovalPrompt) -> SendResult:
        turn = self._open_turn()
        if turn is None:
            self._asked_in_words(prompt)
            return SendResult(success=False, error="No Twring call or chat is open for this approval")
        if turn.surface == "text":
            shown = await self._ask_in_chat(turn, prompt)
            if not shown.success:
                self._asked_in_words(prompt)
            return shown
        if "once" not in prompt.choices or not prompt.request_id:
            # Hermes could not show the whole command on the card: nobody approves what they cannot read.
            await self._deliver_text(
                turn,
                "\n\nHermes wants to run a command that is too long to show here, so it can only be "
                "declined from the phone. Approve it at the computer if you want it to run.",
            )
            return SendResult(success=True)
        self._approvals[prompt.request_id] = (prompt.session_key, _turn_key(turn.channel, turn.turn_id), None)
        await self._emit(turn, [approval_required(turn, prompt.request_id, prompt.command, prompt.description)])
        return SendResult(success=True, message_id=prompt.request_id)

    async def send_clarify(self, chat_id: str, question: str, choices: Optional[list], clarify_id: str,
                           session_key: str, metadata: Optional[dict[str, Any]] = None) -> SendResult:
        """Hermes's question with fixed answers, as a card on the typed turn it was asked in. Wherever
        the card would not do (a call, an older app or server, a part that does not fit) Hermes asks in
        its own numbered text, as it always did."""
        if choices and await self._ask_choice(str(question or ""), list(choices), clarify_id, session_key):
            return SendResult(success=True, message_id=clarify_id)
        return await super().send_clarify(chat_id, question, choices, clarify_id, session_key, metadata)

    async def _ask_choice(self, question: str, choices: list, clarify_id: str, session_key: str) -> bool:
        turn = self._turn_for()
        if turn is None or turn.finished or not turn.takes_choices or not _is_twring_session(session_key):
            return False
        if _turn_key(turn.channel, turn.turn_id) in self._orphan_text:
            return False
        if self._choice is not None and not self._choice.turn.finished:
            return False
        try:
            from tools import clarify_gateway

            entry = clarify_gateway._entries.get(clarify_id)
            wait_s = float(clarify_gateway.get_clarify_timeout())
            card = choice_required(
                turn, clarify_id, question, choices, multiple=bool(entry.multi_select), expires_in_s=wait_s
            )
            # So that words typed after a dropped link still answer it, as they do Hermes's own text.
            if card is None or entry.event.is_set() or not clarify_gateway.mark_awaiting_text(clarify_id):
                return False
        except Exception as error:  # a Hermes that keeps its questions another way
            logger.info("Twring: a question goes out as text (%s)", type(error).__name__)
            return False
        labels = {option["id"]: str(label).strip() for option, label in zip(card["options"], choices)}
        self._choice = choice = Choice(turn, clarify_id, labels, entry)
        if await self._emit(turn, [card]):
            return True
        if self._choice is choice:
            self._choice = None
        return False

    async def retire_clarify_card(self, clarify_id: str, notice: str = "") -> None:
        """Hermes says a question is over without a tap: its time ran out, the owner typed the answer
        to it, or they wrote something else. Hermes counts on the card being gone before the first await."""
        choice = self._choice
        if choice is None or choice.choice_id != clarify_id:
            return
        self._choice = None
        answer = getattr(choice.entry, "response", None)
        if answer is None:
            outcome = "expired"
        else:  # Hermes marks a question it withdrew or skipped with a NUL
            outcome = "cancelled" if answer == "" or str(answer).startswith("\x00") else "answered"
        await self._close_choice(choice, outcome)

    async def _ask_in_chat(self, turn: TurnState, prompt: ExecApprovalPrompt) -> SendResult:
        """Shows Hermes's own approval as the typed turn's card. False sends Hermes's text prompt
        instead: the card holds the whole command, or opens to it, or is not used."""
        request_id = prompt.request_id
        if not request_id or "once" not in prompt.choices:
            return SendResult(success=False, error="Twring cannot show this approval as a card")
        if request_id in self._approvals:
            return SendResult(success=True, message_id=request_id)
        key = _turn_key(turn.channel, turn.turn_id)
        if self._has_card(key):
            return SendResult(success=False, error="Another approval already waits on this Twring turn")
        kind = getattr(prompt, "kind", "command")  # not in Hermes 0.23.2
        card = typed_approval_required(
            turn, request_id, prompt.command, prompt.description, _approval_wait_s(), kind=kind
        )
        if card is None:
            return SendResult(success=False, error="The command is too long for Twring's approval card")
        self._approvals[request_id] = (prompt.session_key, key, None)
        if not self._watch_approval(prompt.session_key, request_id):
            self._approvals.pop(request_id, None)  # settled already: a card now could not be answered
            return SendResult(success=True)
        if not await self._emit(turn, [card]):
            self._approvals.pop(request_id, None)
            return SendResult(success=False, error="Twring is not connected")
        self._card_shown(request_id, whole="detail" not in card)
        return SendResult(success=True, message_id=request_id)

    def _card_shown(self, request_id: str, *, whole: bool) -> None:
        self._card_at = {known: at for known, at in self._card_at.items() if known in self._approvals}
        self._card_at[request_id] = self._shown_now() if whole else None

    def _has_card(self, key: str) -> bool:
        """Whether the turn `key` shows an approval now. Twring takes one a turn and denies a second at
        once, which Hermes would hear as the owner's no."""
        return any(turn_key == key for _, turn_key, _ in self._approvals.values())

    def _watch_approval(self, session_key: str, request_id: str) -> bool:
        """Closes the card when Hermes stops waiting (its timeout, `/stop`, an answer given somewhere
        else). False when it already has. Hermes says here which request ended, and only in its
        approval hook, next on the same thread, what the answer was."""
        try:
            from tools.approval import observe_gateway_settle
        except ImportError:
            return True  # an older Hermes: the card closes with its turn

        def ended(reason: str) -> None:
            if reason == "resolved":
                note_answered(session_key, request_id)
                self._waiter.settled_unless_told(request_id, CHOICE_S)
                return
            self._waiter.settled(request_id, "timeout" if reason == "timeout" else "cancelled")

        return bool(observe_gateway_settle(session_key, request_id, ended))

    async def _close_chat_approval(self, request_id: str, by: str, decision: str = "deny") -> None:
        """Hermes no longer waits for a request shown on a typed turn. The card closes with what came of
        it: allowed only when the owner allowed it somewhere else. Calls keep their own way."""
        entry = self._approvals.get(request_id)
        turn = self._turns.get(entry[1]) if entry is not None else None
        if entry is None or (turn is not None and turn.surface != "text"):
            return
        self._approvals.pop(request_id, None)
        self._card_at.pop(request_id, None)
        _answer(entry[2], "deny")
        if turn is not None and not turn.finished:
            self.resume_typing_for_chat(CHAT_ID)
            await self._emit(turn, [turn.event("approval.resolved", approval_id=request_id, decision=decision, by=by)])

    def _drop_chat_approvals(self, key: str) -> None:
        """The typed turn `key` was cancelled: nothing it asked can be answered any more. Hermes is told
        so too, or a later typed `/approve` would allow what a closed card asked."""
        self._end_holds(key=key)
        for approval_id, (session_key, turn_key, waiting) in list(self._approvals.items()):
            if turn_key != key:
                continue
            self._approvals.pop(approval_id, None)
            self._card_at.pop(approval_id, None)
            if waiting is not None:
                _answer(waiting, "deny")
            else:
                self._deny_in_hermes(session_key, approval_id)

    def _deny_in_hermes(self, session_key: str, approval_id: str) -> None:
        try:
            self._answer_hermes(session_key, approval_id, "deny")
        except Exception as error:  # Hermes's own timeout still ends it as a no
            logger.warning("Twring: could not end a waiting approval (%s)", type(error).__name__)

    def _hold_open_turn(self, session_key: str, request_id: str) -> None:
        """A phone card waits for an answer: the open turn says so. A caller learns from it that the
        card is in the chat, and Twring would end a quiet turn."""
        if self._loop is None or not _is_twring_session(session_key) or request_id in self._approvals:
            return
        self._on_phone_card.add(request_id)
        turn = self._open_turn()
        if turn is None or request_id in self._holds or turn.channel not in self._channels:
            return
        label = "Waiting for your OK" if turn.surface == "text" else "Waiting for your OK in the chat"
        beat = self._spawn(self._keep_turn_alive(turn, label, kind="waiting"))
        self._holds[request_id] = (turn, beat)

    def _card_settled(self, request_id: str) -> None:
        self._on_phone_card.discard(request_id)
        self._end_hold(request_id)

    def _end_hold(self, request_id: str) -> None:
        held = self._holds.pop(request_id, None)
        if held is not None:
            held[1].cancel()

    def _end_holds(self, channel: Optional[str] = None, *, key: Optional[str] = None) -> None:
        """Ends the holds on one channel, on one turn, or all of them."""
        for request_id, (turn, _) in list(self._holds.items()):
            if (channel is None or turn.channel == channel) and key in (None, _turn_key(turn.channel, turn.turn_id)):
                self._end_hold(request_id)

    _open_card_timeout_s = 5.0

    def _ask_in_call(
        self, session_key: str, request_id: str, command: str, description: str, timeout_s: float
    ) -> Optional[str]:
        """The phone-approval transport's asker (runs on Hermes's approval worker thread): asks on
        the open Twring call or typed turn for this session and waits for the answer. None means no
        turn can ask."""
        if not _is_twring_session(session_key):
            return None
        loop = self._loop
        if loop is None or loop.is_closed():
            return _to_phone_card("the link is closed")
        opening = asyncio.run_coroutine_threadsafe(
            self._open_call_approval(session_key, request_id, command, description, timeout_s), loop
        )
        try:
            waiting = opening.result(timeout=self._open_card_timeout_s)
        except Exception as error:
            # A late open must not leave a card nobody waits on: stop it, and close any card it sent.
            opening.cancel()
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(self._spawn, self._expire_call_approval(request_id))
            return _to_phone_card(f"it could not be shown there ({type(error).__name__})")
        if waiting is None:
            return None  # _open_call_approval said why
        try:
            answer = waiting.result(timeout=max(float(timeout_s), 0.0))
            return answer if answer is not None else _to_phone_card("the call or the link ended")
        except concurrent.futures.TimeoutError:
            if not waiting.cancel():
                # The answer landed just as the wait ran out: it stands.
                return waiting.result()
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(self._spawn, self._expire_call_approval(request_id))
            return "deny"
        except concurrent.futures.CancelledError:
            return None

    async def _open_call_approval(
        self, session_key: str, request_id: str, command: str, description: str, timeout_s: float
    ) -> Optional[concurrent.futures.Future]:
        turn = self._open_turn()
        if turn is None:
            return _to_phone_card("no call or typed message is open")
        key = _turn_key(turn.channel, turn.turn_id)
        waiting: concurrent.futures.Future = concurrent.futures.Future()
        if turn.surface == "text":
            known = self._approvals.get(request_id)
            if known is not None:
                return known[2]  # asked already: one card, one answer
            if self._has_card(key):
                return _to_phone_card("the typed message already shows another")
            card = typed_approval_required(turn, request_id, command, description, timeout_s)
            if card is None:
                return _to_phone_card("it is too long for the typed message's card")
            self._approvals[request_id] = (session_key, key, waiting)
            if not await self._emit(turn, [card]):
                self._approvals.pop(request_id, None)
                return _to_phone_card("the link dropped")
            self._card_shown(request_id, whole="detail" not in card)
            return waiting
        if len(command) > MAX_PHONE_COMMAND:
            # A call that began meanwhile: its card would show a part, with Allow.
            return _to_phone_card("it is too long for a call")
        self._approvals[request_id] = (session_key, key, waiting)
        if not await self._emit(turn, [approval_required(turn, request_id, command, description)]):
            self._approvals.pop(request_id, None)
            return _to_phone_card("the link dropped")
        return waiting

    async def _expire_call_approval(self, request_id: str) -> None:
        """Nobody answered on the call in time: the card closes as denied."""
        entry = self._approvals.pop(request_id, None)
        if entry is None:
            return
        turn = self._turns.get(entry[1])
        if turn is not None and not turn.finished:
            await self._emit(
                turn, [turn.event("approval.resolved", approval_id=request_id, decision="deny", by="timeout")]
            )

    def _release_call_approvals(self) -> None:
        """The call dropped: transport approvals still waiting go back to the transport (None), which
        asks on the phone card with the time left. Gateway approvals of a call stay as they were."""
        for approval_id, (_, _, waiting) in list(self._approvals.items()):
            if waiting is not None:
                self._approvals.pop(approval_id, None)
                _answer(waiting, None)

    def _deny_lost_cards(self) -> None:
        """The link dropped: Twring has expired the cards of its typed turns, so Hermes stops waiting
        for an answer that cannot come."""
        for approval_id, (session_key, turn_key, waiting) in list(self._approvals.items()):
            turn = self._turns.get(turn_key)
            if waiting is not None or turn is None or turn.surface != "text":
                continue
            self._approvals.pop(approval_id, None)
            self._deny_in_hermes(session_key, approval_id)

    async def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        return {"name": "Twring", "type": "dm", "chat_id": chat_id}


class ApprovalWaiter:
    """The adapter's side of `twring_calls.Waiter`: Hermes calls it from its own threads, and the
    work is done on the adapter's loop, in the order asked."""

    def __init__(self, adapter: TwringAdapter) -> None:
        self._adapter = adapter

    def _on_loop(self, fn: Callable[..., Any], *args: Any) -> None:
        loop = self._adapter._loop
        if loop is not None:
            with contextlib.suppress(RuntimeError):  # the loop has closed
                loop.call_soon_threadsafe(fn, *args)

    def hold(self, session_key: str, request_id: str) -> None:
        self._on_loop(self._adapter._hold_open_turn, session_key, request_id)

    def release(self, request_id: str) -> None:
        self._on_loop(self._adapter._card_settled, request_id)

    def settled(self, request_id: str, by: str, decision: str = "deny") -> None:
        self._on_loop(self._close, request_id, by, decision)

    def settled_unless_told(self, request_id: str, after: float) -> None:
        """Answered, but a Hermes whose hook the plugin could not register never says with what: the
        card must still close. Nothing happens when `settled` has closed it by then."""
        self._on_loop(lambda: asyncio.get_running_loop().call_later(after, self._close, request_id, "cancelled"))

    def _close(self, request_id: str, by: str, decision: str = "deny") -> None:
        self._adapter._card_settled(request_id)
        self._adapter._spawn(self._adapter._close_chat_approval(request_id, by, decision))


def _to_phone_card(why: str) -> None:
    """Says in the log why a request is not asked on the open call or typed turn, never what it asks."""
    logger.info("Twring: a request goes to the phone card, not the call: %s", why)


def _is_twring_session(session_key: str) -> bool:
    return "twring" in str(session_key).split(":")


def _answer_clarify(clarify_id: str, answer: str) -> bool:
    """False when Hermes no longer waits for this answer."""
    try:
        from tools.clarify_gateway import resolve_gateway_clarify

        return bool(resolve_gateway_clarify(clarify_id, answer))
    except Exception as error:
        logger.warning("Twring: could not answer a question (%s)", type(error).__name__)
        return False


def _own_words(text: str) -> str:
    """A newer Hermes tells the owner they may answer "skip", and has its own mark for it."""
    from tools import clarify_gateway

    word = getattr(clarify_gateway, "SKIP_WORD", None)
    return getattr(clarify_gateway, "SKIPPED", text) if word and text.casefold() == word else text


def _hermes_commands() -> list[dict[str, str]]:
    """What the chat offers after "/". A Hermes that does not list its commands offers none."""
    try:
        from hermes_cli.commands import COMMAND_REGISTRY

        return command_list(COMMAND_REGISTRY)
    except Exception as error:
        logger.info("Twring: no list of commands (%s)", type(error).__name__)
        return []


def _answer(waiting: Optional[concurrent.futures.Future], answer: Optional[str]) -> None:
    """Gives a waiting request its answer, unless it has one or gave up."""
    if waiting is not None:
        with contextlib.suppress(concurrent.futures.InvalidStateError):
            waiting.set_result(answer)


def _approval_wait_s() -> float:
    """How long Hermes waits for an approval (`approvals.timeout`)."""
    try:
        from gateway.platforms.base_exec_approval import approval_timeout_seconds

        return float(approval_timeout_seconds())
    except Exception:
        return APPROVAL_WAIT_S


async def deliver(
    http: Any, server: str, token: str, content: str, *, ring: bool, files: Optional[list[SentFile]] = None,
    exact: bool = False,
) -> dict[str, Any]:
    """Posts `content`, with any uploaded `files`, to the owner's Twring chat with Hermes, then rings
    with its first sentence."""
    text = content.strip() if exact else no_em_dashes(content.strip())
    if not text and not files:
        return {"success": False, "error": "empty message"}
    lost: list[SentFile] = []
    try:
        if files:
            posted, lost = await post_files(http, server, token, text, files, delivery=uuid.uuid4())
        else:
            posted = await post_chat_message(http, server, token, text, origin="agent", exact=exact)
    except LinkError as error:
        if not files or error.code is None:
            return {"success": False, "error": str(error)}
        # Twring refused the message because of its files: the words still go.
        lost, note = files, "\n".join(not_sent_line(file.name, "failed") for file in files)
        try:
            posted = await post_chat_message(http, server, token, f"{text}\n\n{note}".strip(), origin="agent")
        except LinkError as refused:
            return {"success": False, "error": str(refused)}
    if ring:
        reason = _first_sentence(text)
        if reason:
            try:
                await post_ring(http, server, token, reason)
            except LinkError as error:
                logger.info("Twring: saved in the chat, but could not ring: %s", error)
    result: dict[str, Any] = {"success": True, "message_id": posted.message_id}
    if lost:
        result["warnings"] = [not_sent_line(file.name, "failed") for file in lost]
        if lost is not files:  # a later message failed, so the first could not say it
            with contextlib.suppress(LinkError):
                await post_chat_message(http, server, token, "\n".join(result["warnings"]))
    return result


# ── Registration ──────────────────────────────────────────────────────────────────────────────


def check_requirements() -> bool:
    try:
        import httpx  # noqa: F401
        import websockets  # noqa: F401
    except ImportError:
        return False
    return bool(get_scoped_secret("TWRING_TOKEN", ""))


def validate_config(config) -> bool:
    extra = getattr(config, "extra", {}) or {}
    return bool(_setting("TWRING_TOKEN", extra, "token"))


def is_connected(config) -> bool:
    return validate_config(config)


def _env_enablement() -> dict | None:
    if not str(get_scoped_secret("TWRING_TOKEN", "") or "").strip():
        return None
    seed = seed_extra_from_env(
        (("TWRING_SERVER", "server", None), ("TWRING_RING_ON_DELIVERY", "ring_on_delivery", None)),
        home_env="TWRING_HOME_CHANNEL",
        home_default=CHAT_ID,
    )
    return seed


async def _standalone_send(pconfig, chat_id: str, message: str, *, thread_id: Optional[str] = None,
                           media_files: Optional[list] = None, force_document: bool = False) -> dict[str, Any]:
    """Scheduled-job delivery when the gateway is not running: post to the chat, with the job's
    files, then ring. Hermes also sends any message with files this way while the gateway runs: that
    one does not ring, like the same message without files. `media_files` holds `(path, is_voice)` pairs. A file that could not go is named
    in the message and in `warnings`; when nothing else was left to send, that is an error."""
    extra = getattr(pconfig, "extra", {}) or {}
    token = _setting("TWRING_TOKEN", extra, "token")
    if not token:
        return {"success": False, "error": "Twring is not linked: run `hermes twring link`."}
    try:
        server = check_server(_setting("TWRING_SERVER", extra, "server", DEFAULT_SERVER) or DEFAULT_SERVER)
    except LinkError as error:
        return {"success": False, "error": str(error)}
    ring = _setting("TWRING_RING_ON_DELIVERY", extra, "ring_on_delivery", "true").lower() in _TRUTHY
    ring = ring and not list(_ADAPTERS)
    async with platform_http_client(headers={"User-Agent": f"twring-hermes/{PLUGIN_VERSION}"}, follow_redirects=False) as http:
        if not media_files:
            return await deliver(http, server, token, message, ring=ring)
        paths = [str(item[0] if isinstance(item, (list, tuple)) else item) for item in media_files]
        files, missing = await upload_files(
            http, server, token, paths, allowed=files_allowed(), delivery=uuid.uuid4(), total_s=STANDALONE_FILES_S
        )
        text = "\n\n".join(part for part in (message.strip(), "\n".join(missing)) if part)
        # A ring says the job's first sentence, never the line about a file.
        result = await deliver(http, server, token, text, ring=ring and bool(message.strip()), files=files)
    if not result["success"]:
        return result
    lost = result.get("warnings", [])
    warnings, sent = [*missing, *lost], len(files) - len(lost)
    if not sent and not message.strip():
        return {"success": False, "error": " ".join(warnings)}
    # Without `media_delivered` Hermes warns that the files were left out.
    return {**result, "warnings": warnings, "media_delivered": sent > 0}


def _standalone_policy() -> dict[str, Any]:
    """Asks Hermes to give a job's files to `_standalone_send`: by default it refuses a result that
    is only files. Nothing to ask in a Hermes that has no such setting."""
    try:
        from gateway.platform_registry import PlatformEntry
        from gateway.platforms.send_targets import StandaloneSendPolicy
    except ImportError:
        return {}
    if "standalone_send" not in PlatformEntry.__dataclass_fields__:
        return {}
    return {"standalone_send": StandaloneSendPolicy(label="Twring", media=True)}


def _hand_to_adapters(method: str, *args: Any) -> None:
    """From Hermes's worker thread: queue `method(*args)` on each live adapter's loop. Never raises."""
    try:
        adapters = list(_ADAPTERS)
    except Exception:
        return
    for adapter in adapters:
        try:
            loop = adapter._loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(getattr(adapter, method), *args)
        except Exception:
            pass


_told_no_turn = False


def _running_message_id() -> Optional[str]:
    """The id of the Twring message whose turn this thread runs in. Hermes binds the turn's event in a
    context variable and copies it to the threads tools run on; other platforms bind their own event,
    and scheduled jobs and the terminal bind none, so a turn that merely runs at the same time is
    never seen here. Subagents copy the variable but work in a session of their own: left out."""
    try:
        from agent.delegation_context import is_delegated_child_context
        from gateway.session_context import _SESSION_TURN_EVENT
    except ImportError:  # a Hermes that does not say
        global _told_no_turn
        if not _told_no_turn:
            _told_no_turn = True
            logger.info("Twring: this Hermes does not say which turn a tool runs for; tasks will not name their call")
        return None
    event = _SESSION_TURN_EVENT.get()
    if event is None or is_delegated_child_context():
        return None
    platform = getattr(getattr(event, "source", None), "platform", None)
    if getattr(platform, "value", None) != "twring":
        return None
    message_id = getattr(event, "message_id", None)
    return message_id if isinstance(message_id, str) else None


def _hook_id(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _on_pre_tool_call(**kwargs: Any) -> None:
    """Hermes's pre_tool_call hook. It is fail-closed (an error or a slow return blocks the tool)
    and a returned dict could block or change the tool, so this only hands off and returns None."""
    try:
        _hand_to_adapters("_tool_started", _hook_id(kwargs.get("tool_call_id")), str(kwargs.get("tool_name") or ""))
    except Exception:
        pass
    return None


def _on_post_tool_call(**kwargs: Any) -> None:
    """Hermes's post_tool_call hook: hands the tool's end to the adapters and returns None."""
    try:
        _hand_to_adapters(
            "_tool_ended",
            _hook_id(kwargs.get("tool_call_id")),
            str(kwargs.get("tool_name") or ""),
            kwargs.get("status"),
        )
    except Exception:
        pass
    return None


def _on_session_end(**kwargs: Any) -> None:
    """Hermes's on_session_end hook, at the end of every run and before its reply is sent: marks a Twring
    turn whose run failed. An older Hermes says no `failed`; its error text then counts as an answer."""
    try:
        if kwargs.get("failed") is True and (key := _running_message_id()) is not None:
            _hand_to_adapters("_run_failed", key)
    except Exception:
        pass
    return None


def _register_run_hook(ctx) -> None:
    """Apart from the tool hooks: a Hermes without this one still reports its tools."""
    try:
        ctx.register_hook("on_session_end", _on_session_end)
    except Exception:
        logger.debug("Twring: run hook not registered", exc_info=True)


def _register_tool_hooks(ctx) -> bool:
    """Registers the tool hooks; False (Twring is not told about tools) if this Hermes cannot."""
    register_hook = getattr(ctx, "register_hook", None)
    if not callable(register_hook):
        return False
    try:
        register_hook("pre_tool_call", _on_pre_tool_call)
        register_hook("post_tool_call", _on_post_tool_call)
    except Exception:
        logger.debug("Twring: tool hooks not registered", exc_info=True)
        return False
    return True


def register(ctx) -> None:
    """Plugin entry point: Twring as a messaging platform, plus `hermes twring` for linking."""
    try:
        from .cli import interactive_setup, register_cli
    except ImportError:  # loaded directly (tests)
        from cli import interactive_setup, register_cli  # type: ignore[no-redef]

    ctx.register_platform(
        name="twring",
        label="Twring",
        dashboard_description="Call Hermes from your phone and let it call you back, through the Twring app.",
        docs_url="https://github.com/saasagelabs/twring/tree/main/integrations/hermes",
        adapter_factory=TwringAdapter,
        check_fn=check_requirements,
        validate_config=validate_config,
        is_connected=is_connected,
        required_env=["TWRING_TOKEN"],
        install_hint="No extra packages needed (httpx and websockets ship with Hermes)",
        setup_fn=interactive_setup,
        env_enablement_fn=_env_enablement,
        cron_deliver_env_var="TWRING_HOME_CHANNEL",
        standalone_sender_fn=_standalone_send,
        allowed_users_env="TWRING_ALLOWED_USERS",
        allow_all_env="TWRING_ALLOW_ALL_USERS",
        max_message_length=0,
        # A phone call: no tool-progress notes, interim chatter or long-run notices are spoken or
        # posted (they arrived as the "answer" in the first live test); answers still stream.
        display_tier="low",
        display_overrides={"streaming": True},
        emoji="📞",
        pii_safe=True,
        platform_hint=CALL_HINT,
        **_standalone_policy(),
    )
    global _TOOL_HOOKS
    _TOOL_HOOKS = _register_tool_hooks(ctx)
    _register_run_hook(ctx)
    register_cli(ctx)
