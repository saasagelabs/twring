"""Files from the owner's Twring chat: what is accepted, how they are named and fetched."""

import dataclasses
import json
import sys
import time
import uuid

import httpx
import pytest

import twring_files
from twring_files import (
    FileRefused,
    SentFile,
    clean_name,
    fetch_turn_file,
    not_opened_line,
    not_sent_line,
    parse_attachments,
    post_files,
    read_outbound,
    saved_name,
    upload_file,
    upload_files,
)

SERVER = "https://api.twring.com"
FILE_ID = "fil_" + "a2b3c4d5e6" * 2
LINK = f"{SERVER}/v1/files/{FILE_ID}?exp=1&sig=secret"


def attachment(**changes):
    return {
        "id": FILE_ID,
        "name": "notes.txt",
        "mime_type": "text/plain",
        "size_bytes": 5,
        "url": LINK,
        "expires_at": "2099-01-01T00:00:00.000Z",
        **changes,
    }


def turn_file(**changes):
    [file], _ = parse_attachments([attachment(**changes)])
    return file


async def fetch(file, handler, **options):
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as c:
        return await fetch_turn_file(c, SERVER, file, **options)


@pytest.mark.parametrize(
    "bad",
    [
        "x",
        attachment(id="../etc"),
        attachment(name=""),
        attachment(name="n" * 121),
        attachment(mime_type="application/x-sh"),
        attachment(mime_type=["text/plain"]),
        attachment(size_bytes=0),
        attachment(size_bytes=True),
        attachment(size_bytes=10 * 1024 * 1024 + 1),
        attachment(url="https://api.twring.com/" + "a" * 2048),
        attachment(url=None),
        attachment(expires_at="soon"),
        attachment(expires_at=None),
    ],
)
def test_a_bad_attachment_entry_is_dropped_and_counted(bad):
    files, count = parse_attachments([attachment(), bad])
    assert [file.name for file in files] == ["notes.txt"]
    assert count == 1


def test_a_turn_without_files_has_none_and_a_sixth_file_is_counted():
    assert parse_attachments(None) == ([], 0)
    assert parse_attachments([]) == ([], 0)
    assert parse_attachments({"id": FILE_ID}) == ([], 1)
    files, count = parse_attachments([attachment()] * 6)
    assert (len(files), count) == (5, 1)


@pytest.mark.parametrize("name", ["../../etc/passwd", "..\\..\\x.txt", "C:\\x.txt", "/etc/x", "..", ".", " ", "a\x00b\n.txt"])
def test_a_name_cannot_leave_the_cache_folder(name):
    clean = clean_name(name)
    assert clean not in {"", ".", ".."}
    assert not set(clean) & set('/\\:\x00\n')


def test_a_long_name_keeps_its_ending_and_fits_a_file_system():
    assert clean_name("n" * 200 + ".pdf") == "n" * 116 + ".pdf"
    wide = clean_name("写" * 116 + ".pdf")
    assert wide.endswith("写.pdf") and len(wide.encode()) <= 200


def test_a_saved_name_always_ends_in_the_files_real_type():
    assert saved_name("Photo.JPEG", "image/jpeg") == "Photo.JPEG"
    assert saved_name("report", "application/pdf") == "report.pdf"
    assert saved_name("run.exe", "text/plain") == "run.exe.txt"


async def test_a_file_is_fetched_with_no_token():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, content=b"hello")

    assert await fetch(turn_file(), handler) == b"hello"
    assert str(seen[0].url) == LINK
    assert "authorization" not in seen[0].headers


@pytest.mark.parametrize(
    "url",
    [
        "https://evil.example/v1/files/x",
        "http://api.twring.com/v1/files/x",
        "https://api.twring.com:8443/v1/files/x",
        "https://me:pw@api.twring.com/v1/files/x",
        "https://api.twring.com@evil.example/x",
        "https://api.twring.com.evil.example/x",
        "file:///etc/passwd",
        "/v1/files/x",
        "https://api.twring.com:port/x",
    ],
)
async def test_a_link_on_another_host_is_never_requested(url):
    def handler(request):
        raise AssertionError("must not be requested")

    with pytest.raises(FileRefused):
        await fetch(turn_file(url=url), handler)


async def test_a_redirect_is_refused():
    asked = []

    def handler(request):
        asked.append(request.url.host)
        return httpx.Response(302, headers={"location": "https://evil.example/x"})

    with pytest.raises(FileRefused):
        await fetch(turn_file(), handler)
    assert asked == ["api.twring.com"]


@pytest.mark.parametrize("body", [b"", b"hell", b"hello!", b"hello" * 10])
async def test_a_body_longer_or_shorter_than_declared_is_refused(body):
    with pytest.raises(FileRefused):
        await fetch(turn_file(), lambda request: httpx.Response(200, content=body))


async def test_a_404_after_the_links_time_is_reported_as_expired():
    def gone(request):
        return httpx.Response(404)

    late = dataclasses.replace(turn_file(), expires_at=time.time() - 1)
    with pytest.raises(FileRefused) as caught:
        await fetch(late, gone)
    assert caught.value.code == "expired"
    with pytest.raises(FileRefused) as caught:
        await fetch(turn_file(), gone)
    assert caught.value.code == "failed"
    # A computer whose clock is ahead still opens a link the server accepts.
    assert await fetch(late, lambda request: httpx.Response(200, content=b"hello")) == b"hello"


async def test_an_unreachable_or_slow_server_is_a_refusal_that_never_shows_the_link():
    def down(request):
        raise httpx.ConnectError(f"no route to {request.url}")

    with pytest.raises(FileRefused) as caught:
        await fetch(turn_file(), down)
    assert "sig=" not in str(caught.value) and caught.value.__cause__ is None

    async def slow(request):
        await twring_files.asyncio.sleep(5)

    with pytest.raises(FileRefused):
        await fetch(turn_file(), slow, timeout_s=0.05)


def test_the_line_about_a_missing_file_is_one_plain_line():
    assert not_opened_line("a/b\n].pdf", "failed") == "[Twring: a_b_].pdf could not be opened.]"
    assert not_opened_line("a.pdf", "expired") == (
        "[Twring: a.pdf could not be opened: its link expired. Ask your owner to send it again.]"
    )


TOKEN = "cct_" + "a" * 43


def client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def stored(file_id=FILE_ID, status=201):
    return httpx.Response(status, json={"file": {"id": file_id}})


async def upload(handler, **options):
    async with client(handler) as c:
        return await upload_file(
            c, SERVER, TOKEN, name="a b.txt", mime_type="text/plain", data=b"hello", client_id="c1", **options
        )


@pytest.mark.parametrize(
    "name, size, code",
    [
        ("report.pptx", 1, "unsupported_file_type"),
        ("noending", 1, "unsupported_file_type"),
        ("empty.pdf", 0, "empty_file"),
        ("big.pdf", twring_files.MAX_FILE_BYTES + 1, "file_too_large"),
    ],
)
def test_only_twrings_types_and_10_mb_are_read_for_sending(tmp_path, allow_paths, name, size, code):
    allow_paths(lambda path: path)
    (tmp_path / name).write_bytes(b"x" * size)
    with pytest.raises(FileRefused) as refused:
        read_outbound(str(tmp_path / name))
    assert refused.value.code == code


def test_a_file_is_read_at_the_path_hermes_resolved_and_named_to_fit_its_type(tmp_path, allow_paths):
    real = tmp_path / "Chart.PNG"
    real.write_bytes(b"png")
    allow_paths(lambda path: str(real) if path == "/sandbox/x" else None)
    assert read_outbound("/sandbox/x") == ("Chart.PNG", "image/png", b"png")
    assert read_outbound("/sandbox/x", "Sales: May") == ("Sales_ May.png", "image/png", b"png")


def test_a_path_hermes_refuses_or_cannot_check_is_never_opened(tmp_path, allow_paths, monkeypatch):
    path = tmp_path / "a.txt"
    path.write_text("secret")
    monkeypatch.setattr("builtins.open", lambda *a, **k: pytest.fail("opened a file"))

    def broken(path):
        raise RuntimeError("no sandbox")

    for check in (lambda path: None, broken):
        allow_paths(check)
        with pytest.raises(FileRefused, match="not_allowed"):
            read_outbound(str(path))
    monkeypatch.setitem(sys.modules, "gateway.platforms.base", None)  # a Hermes without the check
    with pytest.raises(FileRefused, match="not_allowed"):
        read_outbound(str(path))


def test_the_owner_reads_the_files_name_and_never_its_path():
    line = "I could not send report.pptx: Twring can send photos, PDFs, Word, Excel and text files only."
    for path in ("/home/me/secret/report.pptx", "C:\\Users\\me\\report.pptx", "report.pptx"):
        assert not_sent_line(path, "unsupported_file_type") == line
    assert not_sent_line("a.pdf", "some_new_code") == "I could not send a.pdf: it did not reach Twring."


async def test_upload_sends_bytes_name_type_and_client_id():
    seen = []
    sent = await upload(lambda request: seen.append(request) or stored())
    assert sent == SentFile(FILE_ID, "a b.txt", "text/plain")
    [request] = seen
    assert request.url.path == "/v1/connectors/files"
    assert dict(request.url.params) == {"local_agent": "hermes", "client_id": "c1", "name": "a b.txt"}
    assert request.headers["content-type"] == "text/plain" and request.content == b"hello"
    assert request.headers["authorization"] == f"Bearer {TOKEN}"


@pytest.mark.parametrize("first", ["lost", 500])
async def test_a_retried_upload_reuses_its_client_id(first):
    ids = []

    def answer(request):
        ids.append(request.url.params["client_id"])
        if len(ids) > 1:
            return stored(status=200)
        if first == "lost":
            raise httpx.ReadError("gone", request=request)
        return httpx.Response(500)

    assert (await upload(answer)).id == FILE_ID
    assert ids == ["c1", "c1"]


@pytest.mark.parametrize("status, code", [(413, "file_too_large"), (507, "storage_full"), (429, "files_daily_limit")])
async def test_upload_refusals_keep_twrings_code_and_are_not_retried(status, code):
    asked = []

    def answer(request):
        asked.append(1)
        return httpx.Response(status, json={"error": {"code": code, "message": "No."}})

    with pytest.raises(FileRefused, match=code):
        await upload(answer)
    assert len(asked) == 1


async def test_the_owner_reads_twrings_own_reason_for_a_word_or_excel_file(tmp_path, allow_paths):
    allow_paths(lambda path: path)
    (tmp_path / "budget.xlsx").write_bytes(b"PK")
    said = "This Excel file has macros,\n so it can't be sent."
    types = []

    def answer(request):
        types.append(request.headers["content-type"])
        return httpx.Response(415, json={"error": {"code": "unsupported_file_type", "message": said}})

    async with client(answer) as c:
        paths = [str(tmp_path / "budget.xlsx")]
        _, missing = await upload_files(c, SERVER, TOKEN, paths, allowed=True, delivery=uuid.uuid4())
        assert missing == ["I could not send budget.xlsx. This Excel file has macros, so it can't be sent."]
        assert types == ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]
        # Off (the default): the file is never looked at, whatever its type.
        allow_paths(lambda path: pytest.fail("looked at a file"))
        assert await upload_files(c, SERVER, TOKEN, paths, allowed=False, delivery=uuid.uuid4()) == (
            [], [twring_files.FILES_OFF_LINE])
    assert len(types) == 1


@pytest.mark.parametrize("message", [None, 5, "", " \n "])
async def test_a_refusal_without_words_falls_back_to_ours(message):
    with pytest.raises(FileRefused) as refused:
        await upload(lambda r: httpx.Response(415, json={"error": {"code": "unsupported_file_type", "message": message}}))
    assert refused.value.said is None


async def test_an_upload_that_fails_twice_hangs_or_answers_nonsense_is_a_failed_file():
    import asyncio

    async def hang(request):
        await asyncio.sleep(30)

    for answer, options in (
        (lambda request: httpx.Response(502), {}),
        (lambda request: httpx.Response(302, headers={"location": "https://evil.example"}), {}),
        (lambda request: httpx.Response(201, json={"file": {"id": "../x"}}), {}),
        (lambda request: httpx.Response(201, text="ok"), {}),
        (hang, {"timeout_s": 0.05}),
    ):
        with pytest.raises(FileRefused, match="failed"):
            await upload(answer, **options)


async def test_one_bad_file_does_not_stop_the_others_and_each_has_its_own_client_id(tmp_path, allow_paths):
    allow_paths(lambda path: path)
    for name in ("a.txt", "b.pptx", "c.txt"):
        (tmp_path / name).write_text(name)
    ids = []
    async with client(lambda request: ids.append(request.url.params["client_id"]) or stored()) as c:
        files, missing = await upload_files(
            c, SERVER, TOKEN, [str(tmp_path / n) for n in ("a.txt", "b.pptx", "c.txt")], allowed=True, delivery=uuid.uuid4()
        )
    assert [file.name for file in files] == ["a.txt", "c.txt"]
    assert missing == ["I could not send b.pptx: Twring can send photos, PDFs, Word, Excel and text files only."]
    assert len(set(ids)) == 2 and all(uuid.UUID(i) for i in ids)


async def test_a_retried_post_reuses_its_idempotency_key_and_files_go_five_to_a_message():
    posts = []

    def answer(request):
        posts.append((request.headers["idempotency-key"], json.loads(request.content)))
        if len(posts) == 1:
            raise httpx.ReadError("gone", request=request)
        return httpx.Response(201, json={"message_id": "msg_" + "a" * 20, "delivery": "push"})

    files = [SentFile(f"fil_{c * 20}", "a.txt", "text/plain") for c in "abcdefg"]
    async with client(answer) as c:
        posted, lost = await post_files(c, SERVER, TOKEN, "Here", files, delivery=uuid.uuid4())
    assert posted.message_id == "msg_" + "a" * 20 and lost == []
    keys = [key for key, _ in posts]
    assert keys[0] == keys[1] != keys[2]
    assert [(body["text"], len(body["file_ids"])) for _, body in posts[1:]] == [("Here", 5), ("", 2)]


async def test_while_files_are_off_no_path_is_looked_at_and_no_name_is_told(monkeypatch):
    monkeypatch.setattr(twring_files, "read_outbound", lambda *a: pytest.fail("the file was looked at"))
    files, missing = await upload_files(
        None, SERVER, TOKEN, ["/home/me/salary.pdf", "/b.png"], allowed=False, delivery=uuid.uuid4(), name="salary.pdf")
    assert (files, missing) == ([], [twring_files.FILES_OFF_LINE]) and "salary" not in missing[0]
