"""Linking Hermes to a Twring account, and Twring calls that use the computer token."""

import json

import httpx
import pytest

from twring_link import (
    LinkError,
    cancel_approval,
    check_server,
    create_approval,
    post_chat_message,
    post_message,
    post_message_delivery,
    cancel_ring,
    post_ring,
    start_link,
    wait_approval,
    wait_for_approval,
)

SERVER = "https://api.twring.com"
TOKEN = "cct_" + "a" * 43
POLL = "clp_" + "b" * 43


def client(handler):
    return httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=False)


def link_response():
    return {
        "request_id": "lr_1",
        "code": "ABCD-EFGH",
        "poll_token": POLL,
        "expires_at": "2026-11-10T10:10:00.000Z",
        "server_time": "2026-11-10T10:00:00.000Z",
    }


class TestCheckServer:
    def test_https_is_accepted_without_a_trailing_slash(self):
        assert check_server("https://api.twring.com/") == "https://api.twring.com"

    def test_local_http_is_accepted_for_development(self):
        assert check_server("http://localhost:8080") == "http://localhost:8080"

    @pytest.mark.parametrize("url", ["http://api.twring.com", "ftp://x", "api.twring.com", "https://"])
    def test_anything_else_is_refused(self, url):
        with pytest.raises(LinkError):
            check_server(url)


def test_start_link_offers_hermes_and_returns_the_code():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["body"] = json.loads(request.content)
        seen["auth"] = request.headers.get("authorization")
        return httpx.Response(201, json=link_response())

    with client(handler) as c:
        link = start_link(c, SERVER, "my-vps (Hermes)")
    assert seen["url"] == f"{SERVER}/v1/connectors/link-requests"
    assert seen["body"] == {
        "computer_name": "my-vps (Hermes)",
        "agents": [{"local_agent": "hermes", "kind": "acp", "label": "Hermes"}],
    }
    assert seen["auth"] is None
    assert link.code == "ABCD-EFGH"
    assert link.request_id == "lr_1"


def test_a_long_computer_name_is_cut_to_twrings_limit():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        return httpx.Response(201, json=link_response())

    with client(handler) as c:
        start_link(c, SERVER, "x" * 100)
    assert len(seen["body"]["computer_name"]) <= 40


def test_start_link_explains_a_refusal():
    def handler(request):
        return httpx.Response(429, json={"error": {"code": "rate_limited", "message": "Too many tries."}})

    with client(handler) as c, pytest.raises(LinkError, match="Too many tries."):
        start_link(c, SERVER, "vps")


def test_waiting_polls_with_the_poll_token_until_approved():
    answers = iter([{"status": "pending"}, {"status": "approved", "connector_token": TOKEN, "connector_id": "con_1"}])
    auths = []

    def handler(request):
        auths.append(request.headers.get("authorization"))
        assert request.url.path == "/v1/connectors/link-requests/lr_1"
        assert request.url.params.get("wait") == "25"
        return httpx.Response(200, json=next(answers))

    with client(handler) as c:
        link = start_link(client(lambda r: httpx.Response(201, json=link_response())), SERVER, "vps")
        result = wait_for_approval(c, SERVER, link, now=lambda: 0.0)
    assert auths == [f"Bearer {POLL}", f"Bearer {POLL}"]
    assert result.token == TOKEN
    assert result.connector_id == "con_1"


@pytest.mark.parametrize(("status", "message"), [("expired", "expired"), ("rejected", "declined")])
def test_waiting_stops_when_the_phone_says_no_or_time_runs_out(status, message):
    def handler(request):
        return httpx.Response(200, json={"status": status})

    with client(handler) as c:
        link = start_link(client(lambda r: httpx.Response(201, json=link_response())), SERVER, "vps")
        with pytest.raises(LinkError, match=message):
            wait_for_approval(c, SERVER, link, now=lambda: 0.0)


def test_waiting_gives_up_after_the_code_expires():
    def handler(request):
        return httpx.Response(200, json={"status": "pending"})

    clock = iter([0.0, 0.0, 700.0])
    with client(handler) as c:
        link = start_link(client(lambda r: httpx.Response(201, json=link_response())), SERVER, "vps")
        with pytest.raises(LinkError, match="expired"):
            wait_for_approval(c, SERVER, link, now=lambda: next(clock))


def test_a_malformed_approval_never_yields_a_token():
    def handler(request):
        return httpx.Response(200, json={"status": "approved", "connector_token": "not-a-token", "connector_id": "c"})

    with client(handler) as c:
        link = start_link(client(lambda r: httpx.Response(201, json=link_response())), SERVER, "vps")
        with pytest.raises(LinkError):
            wait_for_approval(c, SERVER, link, now=lambda: 0.0)


@pytest.mark.asyncio
async def test_post_message_sends_hermes_text_to_the_twring_chat_with_the_token():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["key"] = request.headers.get("idempotency-key")
        seen["body"] = json.loads(request.content)
        return httpx.Response(201, json={"message_id": "msg_1", "delivery": "push"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        delivery = await post_message(c, SERVER, TOKEN, "Backup finished.")
    assert seen["url"] == f"{SERVER}/v1/connectors/messages"
    assert seen["auth"] == f"Bearer {TOKEN}"
    assert seen["key"]
    assert seen["body"] == {"local_agent": "hermes", "text": "Backup finished.", "origin": "agent"}
    assert delivery == "push"


@pytest.mark.asyncio
async def test_post_message_asks_why_and_keeps_only_a_known_reason_for_no_notification():
    answers = iter(
        [
            {"message_id": "msg_1", "delivery": "none", "delivery_why": "on_call"},
            {"message_id": "msg_2", "delivery": "none", "delivery_why": "chat_open"},
            {"message_id": "msg_3", "delivery": "push", "delivery_why": "on_call"},
            {"message_id": "msg_4", "delivery": "none", "delivery_why": "something_new"},
            {"message_id": "msg_5", "delivery": "none"},
            ["not", "an", "object"],
        ]
    )
    asked = []

    def handler(request):
        asked.append(request.headers.get("twring-delivery-why"))
        return httpx.Response(201, json=next(answers))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        got = [(await post_message_delivery(c, SERVER, TOKEN, "hi"))[:2] for _ in range(6)]
    assert asked == ["1"] * 6
    assert got == [
        ("none", "on_call"),
        ("none", "chat_open"),
        ("push", None),
        ("none", None),
        ("none", None),
        ("none", None),
    ]


async def test_a_post_returns_twrings_message_id():
    real = "msg_" + "a2b3c4d5e6" * 2
    answers = iter([{"message_id": real, "delivery": "push"}, {"message_id": "twring"}, {"message_id": 7}, {}, ["x"]])

    async with async_client(lambda request: httpx.Response(201, json=next(answers))) as c:
        got = [await post_chat_message(c, SERVER, TOKEN, "hi") for _ in range(5)]
    assert [posted.message_id for posted in got] == [real, None, None, None, None]
    assert (got[0].delivery, got[0].why) == ("push", None)


@pytest.mark.asyncio
async def test_post_message_refusal_is_an_error_without_the_token():
    def handler(request):
        return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "Sign in."}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(LinkError) as caught:
            await post_message(c, SERVER, TOKEN, "hi")
    assert TOKEN not in str(caught.value)


@pytest.mark.asyncio
async def test_a_call_reply_after_hang_up_is_posted_as_that_call_turns_result():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        return httpx.Response(201, json={"message_id": "msg_1", "delivery": "ring"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        delivery = await post_message(c, SERVER, TOKEN, "Tests passed.", origin="call_turn", turn_id="t9")
    assert seen["body"] == {"local_agent": "hermes", "text": "Tests passed.", "origin": "call_turn", "turn_id": "t9"}
    assert delivery == "ring"


@pytest.mark.asyncio
async def test_post_ring_rings_the_owner_with_a_reason_and_the_token():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = json.loads(request.content)
        return httpx.Response(201, json={"invite_id": "inv_1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        await post_ring(c, SERVER, TOKEN, "Backup finished.")
    assert seen["url"] == f"{SERVER}/v1/connectors/ring"
    assert seen["auth"] == f"Bearer {TOKEN}"
    assert seen["body"] == {"local_agent": "hermes", "reason": "Backup finished."}


@pytest.mark.asyncio
async def test_a_refused_ring_is_an_error_without_the_token():
    def handler(request):
        return httpx.Response(409, json={"error": {"code": "ring_busy", "message": "Already ringing."}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(LinkError, match="Already ringing.") as caught:
            await post_ring(c, SERVER, TOKEN, "hi")
    assert TOKEN not in str(caught.value)


def async_client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=False)


async def test_a_refused_ring_carries_twrings_reason_code():
    def handler(request):
        return httpx.Response(
            409,
            json={"error": {"code": "owner_unavailable", "message": "Do Not Disturb or quiet hours is on.", "request_id": "r"}},
        )

    async with async_client(handler) as c:
        with pytest.raises(LinkError) as caught:
            await post_ring(c, SERVER, TOKEN, "Build failed")
    assert caught.value.code == "owner_unavailable"
    assert str(caught.value) == "Do Not Disturb or quiet hours is on."


async def test_an_unreachable_server_has_no_reason_code():
    def handler(request):
        raise httpx.ConnectError("down", request=request)

    async with async_client(handler) as c:
        with pytest.raises(LinkError) as caught:
            await post_message(c, SERVER, TOKEN, "hi")
    assert caught.value.code is None


INVITE = "inv_" + "a2" * 13


def held(code="owner_busy", status=409, **extra):
    return httpx.Response(status, json={"error": {"code": code, "message": "On another call.", "request_id": "r", **extra}})


async def ring_error(response):
    async with async_client(lambda request: response) as c:
        with pytest.raises(LinkError) as caught:
            await post_ring(c, SERVER, TOKEN, "Build failed")
    return caught.value


@pytest.mark.parametrize(
    "body,expected",
    [
        ({"invite_id": INVITE, "expires_at": "2026-12-26T10:00:30.000Z"}, INVITE),
        ({"invite_id": INVITE + "\n"}, None),
        ({"invite_id": "inv_1"}, None),
        ({"invite_id": 7}, None),
        ({}, None),
        ([], None),
    ],
)
async def test_a_ring_returns_its_id_only_when_it_is_a_real_one(body, expected):
    async with async_client(lambda request: httpx.Response(201, json=body)) as c:
        assert await post_ring(c, SERVER, TOKEN, "Build failed") == expected


async def test_a_ring_answered_without_json_still_rang():
    async with async_client(lambda request: httpx.Response(201, text="ok")) as c:
        assert await post_ring(c, SERVER, TOKEN, "Build failed") is None


async def test_a_ring_held_for_after_the_call_carries_its_id():
    error = await ring_error(held(held_invite_id=INVITE))
    assert (error.code, error.held_invite_id) == ("owner_busy", INVITE)


@pytest.mark.parametrize(
    "response",
    [
        held(),
        held(held_invite_id="inv_1"),
        held(held_invite_id=INVITE.upper()),
        held(held_invite_id=INVITE + "/../x"),
        held(held_invite_id=INVITE + "\n"),
        held(held_invite_id=[INVITE]),
        held(code="ring_pending", held_invite_id=INVITE),
        held(status=503, held_invite_id=INVITE),
        httpx.Response(409, text="busy"),
    ],
)
async def test_anything_else_is_a_plain_refusal(response):
    assert (await ring_error(response)).held_invite_id is None


@pytest.mark.parametrize("status", [200, 404])
async def test_cancel_ring_stops_the_ring_and_accepts_one_already_gone(status):
    seen = []

    def handler(request):
        seen.append((request.method, str(request.url), request.headers["authorization"]))
        return httpx.Response(status, json={})

    async with async_client(handler) as c:
        await cancel_ring(c, SERVER, TOKEN, INVITE)
    assert seen == [("DELETE", f"{SERVER}/v1/connectors/ring/{INVITE}", f"Bearer {TOKEN}")]


async def test_a_ring_that_could_not_be_cancelled_is_an_error_without_the_token():
    async with async_client(lambda request: httpx.Response(500)) as c:
        with pytest.raises(LinkError) as caught:
            await cancel_ring(c, SERVER, TOKEN, INVITE)
    assert TOKEN not in str(caught.value)


def approval(status="pending", approval_id="ap_1"):
    return {"approval_id": approval_id, "status": status, "expires_at": "2026-11-28T10:10:00.000Z"}


async def test_create_approval_asks_for_the_owners_ok_with_the_request_id_as_idempotency_key():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["key"] = request.headers.get("idempotency-key")
        seen["body"] = json.loads(request.content)
        return httpx.Response(201, json=approval())

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        result = await create_approval(
            c, SERVER, TOKEN, request_id="req_1", title="Run a command", description="rm -rf build",
            origin_label="from Telegram", expires_in_s=297,
        )
    assert seen["url"] == f"{SERVER}/v1/connectors/approvals"
    assert seen["auth"] == f"Bearer {TOKEN}"
    assert seen["key"] == "req_1"
    assert seen["body"] == {
        "local_agent": "hermes",
        "request_id": "req_1",
        "title": "Run a command",
        "description": "rm -rf build",
        "origin_label": "from Telegram",
        "expires_in_s": 297,
    }
    assert result == approval()


async def test_create_approval_keeps_every_field_inside_twrings_limits():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json=approval())

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        await create_approval(
            c, SERVER, TOKEN, request_id="req_1", title="t" * 200, description="d" * 900,
            origin_label=None, expires_in_s=5000,
        )
    body = seen["body"]
    assert len(body["title"]) == 80 and len(body["description"]) == 500
    assert body["expires_in_s"] == 600
    assert "origin_label" not in body


@pytest.mark.parametrize(
    "status,code",
    [(404, "agent_not_saved"), (409, "approvals_full"), (409, "approval_private_chat"), (403, "session_scoped"), (500, "boom")],
)
async def test_a_refused_approval_is_an_error_without_the_token(status, code):
    def handler(request):
        return httpx.Response(status, json={"error": {"code": code, "message": f"refused: {code}"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(LinkError) as raised:
            await create_approval(
                c, SERVER, TOKEN, request_id="r", title="t", description="", origin_label=None, expires_in_s=60
            )
    assert TOKEN not in str(raised.value)


async def test_create_approval_when_the_server_is_unreachable_is_an_error():
    def handler(request):
        raise httpx.ConnectError("down")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(LinkError):
            await create_approval(
                c, SERVER, TOKEN, request_id="r", title="t", description="", origin_label=None, expires_in_s=60
            )


async def test_create_approval_with_an_answer_it_cannot_read_is_an_error():
    def handler(request):
        return httpx.Response(201, json={"approval_id": "ap_1", "status": "maybe"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(LinkError):
            await create_approval(
                c, SERVER, TOKEN, request_id="r", title="t", description="", origin_label=None, expires_in_s=60
            )


async def test_wait_approval_long_polls_and_returns_the_decision():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        return httpx.Response(200, json=approval("allowed"))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        result = await wait_approval(c, SERVER, TOKEN, "ap_1", 40)
    assert seen["url"] == f"{SERVER}/v1/connectors/approvals/ap_1?wait=25"
    assert seen["auth"] == f"Bearer {TOKEN}"
    assert result["status"] == "allowed"


async def test_an_approval_the_server_no_longer_knows_counts_as_expired():
    def handler(request):
        return httpx.Response(404, json={"error": {"code": "not_found", "message": "gone"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        result = await wait_approval(c, SERVER, TOKEN, "ap_1", 5)
    assert result["status"] == "expired"


@pytest.mark.parametrize("response", [httpx.Response(502), httpx.Response(429)])
async def test_wait_approval_server_trouble_is_an_error_the_caller_retries(response):
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda request: response)) as c:
        with pytest.raises(LinkError):
            await wait_approval(c, SERVER, TOKEN, "ap_1", 5)


@pytest.mark.parametrize("status", [204, 200, 404])
async def test_cancel_approval_stops_the_card_and_a_gone_approval_is_fine(status):
    seen = {}

    def handler(request):
        seen["method"] = request.method
        seen["url"] = str(request.url)
        return httpx.Response(status)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        await cancel_approval(c, SERVER, TOKEN, "ap_1")
    assert seen == {"method": "DELETE", "url": f"{SERVER}/v1/connectors/approvals/ap_1"}


async def test_cancel_approval_refused_is_an_error():
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(500))) as c:
        with pytest.raises(LinkError):
            await cancel_approval(c, SERVER, TOKEN, "ap_1")
