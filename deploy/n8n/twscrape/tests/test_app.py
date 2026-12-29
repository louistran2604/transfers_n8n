import asyncio
import json
import sys
import unittest
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from itertools import chain, repeat
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app
from twscrape.accounts_pool import AccountsPool
from twscrape.models import TextLink
from twscrape.xclid import get_scripts_list


def source(source_id="source-1", x_user_id="330262748"):
    return {"source_id": source_id, "username": "transfer_source", "x_user_id": x_user_id}


class FakeTweet:
    def __init__(self, post_id, content, *, quote=None, retweet=None, links=None):
        self.id_str = post_id
        self.rawContent = content
        self.date = datetime(2026, 7, 27, 12, 0, tzinfo=timezone.utc)
        self.url = f"https://x.com/transfer_source/status/{post_id}"
        self.quotedTweet = quote
        self.retweetedTweet = retweet
        self.links = links or []

    def json(self):
        return json.dumps({
            "id": int(self.id_str), "id_str": self.id_str, "rawContent": self.rawContent,
            "links": [vars(link) for link in self.links],
        })


class FakeAPI:
    def __init__(self):
        self.limits = []

    async def user_tweets(self, user_id, limit):
        self.limits.append((user_id, limit))
        if user_id == 222:
            raise app.NoAccountError()
        if user_id == 333:
            await asyncio.sleep(0.01)
        yield FakeTweet("900000000000000001", "Direct transfer report")
        yield FakeTweet("900000000000000002", "Quote comment", quote=SimpleNamespace(rawContent="Quoted transfer report"))
        yield FakeTweet("900000000000000003", "RT @source: ignored", retweet=object())


class FakeAccountPool:
    def __init__(self, account):
        self.account = account
        self.saved = []

    async def get_account(self, name):
        return self.account

    async def save(self, account):
        self.saved.append(account)


class TwscrapeServiceTests(unittest.IsolatedAsyncioTestCase):
    def test_xclid_parser_accepts_current_sixteen_hex_chunk_hashes(self):
        html = '<script>({346:"da4b24827ee0cd88"})</script>'
        self.assertEqual(
            get_scripts_list(html),
            ["https://abs.twimg.com/responsive-web/client-web/346.da4b24827ee0cd88a.js"],
        )

    def test_normalization_preserves_string_ids_handles_quotes_and_drops_retweets(self):
        direct = app.normalize_tweet(source(), FakeTweet("900000000000000001", "Direct transfer report"))
        self.assertIsNotNone(direct)
        self.assertIsInstance(direct["x_user_id"], str)
        self.assertIsInstance(direct["external_post_id"], str)
        self.assertEqual(direct["raw_payload"]["id"], "900000000000000001")

        quoted = app.normalize_tweet(source(), FakeTweet("900000000000000002", "Quote comment", quote=SimpleNamespace(rawContent="Quoted transfer report")))
        self.assertTrue(quoted["is_quote"])
        self.assertIn("Quoted post:\nQuoted transfer report", quoted["content"])

        retweet = app.normalize_tweet(source(), FakeTweet("900000000000000003", "RT @source: ignored", retweet=object()))
        self.assertIsNone(retweet)

    def test_request_validation_keeps_user_ids_as_strings_and_limits_to_twenty(self):
        sources, limit = app.validate_collect_request({"sources": [source()], "limit": 20})
        self.assertEqual(limit, 20)
        self.assertEqual(sources[0]["x_user_id"], "330262748")
        self.assertIsInstance(sources[0]["x_user_id"], str)
        with self.assertRaises(ValueError):
            app.validate_collect_request({"sources": [source()], "limit": 21})
        with self.assertRaises(ValueError):
            app.validate_collect_request({"sources": [{**source(), "x_user_id": 330262748}], "limit": 20})

    async def test_partial_source_failure_keeps_successful_posts(self):
        api = FakeAPI()
        result = await app.Collector(api, concurrency=2).collect([
            source("source-1", "111"),
            source("source-2", "222"),
            source("source-3", "333"),
        ], 20)
        self.assertEqual(len(result["posts"]), 4)
        self.assertEqual(result["errors"], [{
            "source_id": "source-2",
            "username": "transfer_source",
            "x_user_id": "222",
            "code": "account_unavailable",
            "message": "X account unavailable",
            "retryable": True,
        }])
        self.assertEqual(api.limits, [(111, 20), (222, 20), (333, 20)])

    async def test_real_madrid_announcement_preserves_original_post_and_ignores_other_links(self):
        url = "https://www.realmadrid.com/es-ES/noticias/club/comunicados/comunicado-oficial-thiago-29-12-2026"
        content = "Comunicado Oficial: Thiago https://t.co/PhPdFFRPVu"
        link = TextLink.parse({"expanded_url": url + "?utm_source=X", "url": "https://t.co/PhPdFFRPVu"})
        lookalike = TextLink.parse({"expanded_url": url.replace(".com/", ".com.example.net/"), "url": "https://t.co/example"})

        class AnnouncementAPI:
            async def user_tweets(self, user_id, limit):
                yield FakeTweet(str(user_id) + "1", content, links=[lookalike, link])
                yield FakeTweet(str(user_id) + "2", content, links=[lookalike])

        article = {"url": url, "text": "Real Madrid confirmed Thiago Pitarch's loan to Racing Santander through June 30, 2027."}
        with patch.object(app, "fetch_announcement", new_callable=AsyncMock, return_value=article) as fetch:
            result = await app.Collector(AnnouncementAPI()).collect([source(), source("club", "14872237")], 20)
        self.assertEqual(result["errors"], [])
        fetch.assert_awaited_once()
        self.assertEqual(fetch.await_args.args[1], url)
        self.assertEqual([post["content"] for post in result["posts"]], [content] * 4)
        attached = [post for post in result["posts"] if post["raw_payload"].get("official_announcement")]
        self.assertEqual(len(attached), 1)
        self.assertEqual(attached[0]["external_post_id"], "148722371")
        self.assertEqual(attached[0]["raw_payload"]["official_announcement"], article)

    async def test_announcement_reads_article_body_and_fails_open(self):
        article_text = "Thiago Pitarch joins Racing Santander on loan through June 30, 2027."
        response_body = (
            '<script type="application/ld+json">' +
            json.dumps({"@type": "NewsArticle", "description": "Loan through June...", "articleBody": article_text}) +
            "</script>"
        ).encode()

        async def chunks(_size):
            yield response_body

        @asynccontextmanager
        async def response(_url, *, allow_redirects, headers):
            self.assertFalse(allow_redirects)
            self.assertEqual(headers["Accept-Encoding"], "gzip, deflate")
            yield SimpleNamespace(status=status, content_type="text/html", content=SimpleNamespace(iter_chunked=chunks))

        url = "https://www.realmadrid.com/es-ES/noticias/club/comunicados/comunicado-oficial-thiago-29-12-2026"
        session = SimpleNamespace(get=response)
        status = 200
        self.assertEqual(await app.fetch_announcement(session, url), {"url": url, "text": article_text})
        with patch.object(app, "ARTICLE_MAX_BYTES", 32):
            self.assertIsNone(await app.fetch_announcement(session, url))
        status = 302
        self.assertIsNone(await app.fetch_announcement(session, url))
        status, response_body = 200, b'<script type="application/ld+json">invalid</script>'
        self.assertIsNone(await app.fetch_announcement(session, url))

    async def test_collection_waits_for_a_timeline_quota_reset(self):
        now = datetime(2026, 12, 16, 11, 0, tzinfo=timezone.utc)
        account = SimpleNamespace(username="test-account")
        probe = AsyncMock(side_effect=[None, None, account])
        next_available = AsyncMock(return_value="11:15:00")

        class FakeWaitingAPI:
            def __init__(self, pool):
                self.pool = pool
                self.pool.get_for_queue = probe
                self.pool.next_available_at = next_available

            async def user_tweets(self, user_id, limit):
                await self.pool.get_for_queue_or_wait("UserTweets")
                yield FakeTweet("900000000000000001", "Transfer after quota reset")

        with (
            patch.object(app, "API", FakeWaitingAPI),
            patch.object(app, "required_environment", return_value="test-cookie"),
            patch.object(app, "configure_account", new_callable=AsyncMock),
            patch("twscrape.accounts_pool.utc.now", side_effect=chain([now], repeat(now + timedelta(minutes=14)))),
            patch("twscrape.accounts_pool.asyncio.sleep", new_callable=AsyncMock),
        ):
            started = {}
            await app.on_startup(started)
            result = await started["collector"].collect([source()], 20)

        self.assertEqual(result["errors"], [])
        self.assertEqual(len(result["posts"]), 1)
        self.assertEqual(probe.await_count, 3)
        self.assertGreater(app.PER_SOURCE_TIMEOUT_SECONDS, app.ACCOUNT_WAIT_SECONDS)

    async def test_status_reports_explicit_cooldown_and_resumes(self):
        pool = app.TimelinePool()
        pool.stats = AsyncMock(return_value={"active": 1})
        collector = app.Collector(SimpleNamespace(pool=pool))
        entered = asyncio.Event()
        release = asyncio.Event()

        async def collect(sources, limit):
            entered.set()
            await release.wait()
            return {"posts": [], "errors": []}

        collector.collect = collect
        request = SimpleNamespace(app={"api": collector.api, "collector": collector},
                                  json=AsyncMock(return_value={"sources": [source()]}))

        async def status():
            return json.loads((await app.health_handler(request)).body)

        self.assertEqual((await status())["collection"], "idle")
        task = asyncio.create_task(app.collect_handler(request))
        await entered.wait()
        with patch.object(AccountsPool, "lock_until", new_callable=AsyncMock) as lock:
            await pool.lock_until(app.ACCOUNT_NAME, "UserTweets", 1200, 3)
            lock.assert_awaited_once_with(app.ACCOUNT_NAME, "UserTweets", 1200, 3)
        with patch.object(app, "time", return_value=900):
            self.assertEqual((await status())["collection"], "waiting_for_x")
            self.assertEqual((await status())["retry_at"], "1970-01-01T00:20:00Z")
        with patch.object(app, "time", return_value=1200):
            self.assertEqual((await status())["collection"], "collecting")
        release.set()
        await task
        self.assertEqual((await status())["collection"], "idle")

    async def test_collection_deadline_keeps_finished_sources(self):
        class FakeStalledAPI(FakeAPI):
            async def user_tweets(self, user_id, limit):
                if user_id == 333:
                    await asyncio.Event().wait()
                async for tweet in super().user_tweets(user_id, limit):
                    yield tweet

        with patch.object(app, "RUN_TIMEOUT_SECONDS", 0.01):
            result = await app.Collector(FakeStalledAPI()).collect([source(), source("slow", "333")], 20)

        self.assertEqual(len(result["posts"]), 2)
        self.assertEqual([(error["source_id"], error["code"]) for error in result["errors"]], [("slow", "run_timeout")])

    async def test_startup_reactivates_persisted_account_with_same_cookies(self):
        account = SimpleNamespace(
            cookies={"auth_token": "token", "ct0": "ct0"},
            active=False,
            error_msg="X account unavailable",
            headers={"authorization": "stale"},
            locks={"timeline": "stale"},
        )
        pool = FakeAccountPool(account)
        await app.configure_account(SimpleNamespace(pool=pool), "token", "ct0")

        self.assertTrue(account.active)
        self.assertIsNone(account.error_msg)
        self.assertEqual(account.headers, {})
        self.assertEqual(account.locks, {})
        self.assertEqual(pool.saved, [account])


if __name__ == "__main__":
    unittest.main()
