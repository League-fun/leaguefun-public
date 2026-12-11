#!/usr/bin/env python3
"""Reconcile block-pinned Base Gateway liabilities from complete event history."""

import json
import os
import pathlib
import sys
import tempfile

sys.path.insert(0, os.path.dirname(__file__))
from rpc_client import RpcClientError, call as rpc_call

PROXY = "0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
IMPLEMENTATION = "0x3830b30c3930fbFDFE6f211Fbb2ECc194a0021e6"
GATEWAY_FIXTURE = "test/fixtures/base-mainnet/contracts/LegacyGateway.sol"
GATEWAY_FIXTURE_BLOB = "d227eb092345d3604fea9c336d574814c3518956"
INTERFACE_FIXTURE = "test/fixtures/base-mainnet/contracts/interfaces/IGateway.sol"
INTERFACE_FIXTURE_BLOB = "3b9d44a448fcc7a8d0e361678ba4819882ca89b9"
SCAN_START_BLOCK = 48_495_195
PROGRESS_EVERY_PAGES = 100

TOPICS = {
    "created": "0xfeb3060f8935ac42d8f57cd94db95b2468eef459637fb83d691edb948fe834e6",
    "applied": "0xe798ca6bc77d8f92347f9cb9dc6745afc4335dfd450a7e7ae6346a1bc3e2335c",
    "distributed": "0x6eeed41b43585aac16dc6de2980cace2f79d3bd732d7cfea7d3a25a25bfdeaf3",
    "claimed": "0xd8138f8a3f377c5259ca548e70e4c2de94f129f5a11036a15b69513cba2b426a",
    "referral_accrued": "0xcf97b7e97d6fffde167cf7941d979bb4978cb6cfb8c38cdc1eec2b717834a995",
    "referral_claimed": "0x6cd4d40588b17656762e007b5b0c873a86cc13d23123cd1c44b4389b8aafa105",
    "cancelled": "0xde98697324163aacd28766504a15e8ac2b491c930efcf5321475000989949ee7",
    "seeded": "0x4d1811846bca481155e505dd49cd88bb9d38cfa7e26812312a31753dcf7abaea",
}


class SnapshotError(Exception):
    pass


def fail(message: str) -> None:
    raise SnapshotError(message)


def rpc(method: str, params: list[object]) -> object:
    url = os.environ.get("BASE_MAINNET_RPC_URL", "")
    try:
        return rpc_call(url, method, params)
    except RpcClientError as error:
        fail(str(error))


def word(data: str, index: int) -> int:
    raw = data[2:]
    start = index * 64
    return int(raw[start : start + 64], 16)


def topic_uint(log: dict[str, object], index: int) -> int:
    return int(log["topics"][index], 16)


def topic_address(log: dict[str, object], index: int) -> str:
    return "0x" + log["topics"][index][-40:].lower()


def uint_array(data: str, offset_word: int, base_bytes: int = 0) -> list[int]:
    raw = data[2:]
    offset = base_bytes + word(data, offset_word)
    length = int(raw[offset * 2 : offset * 2 + 64], 16)
    start = offset * 2 + 64
    return [int(raw[start + i * 64 : start + (i + 1) * 64], 16) for i in range(length)]


def address_array(data: str, offset_word: int, base_bytes: int = 0) -> list[str]:
    return [
        "0x" + value.to_bytes(32, "big")[-20:].hex()
        for value in uint_array(data, offset_word, base_bytes)
    ]


def add(mapping: dict[str, int], key: str, amount: int) -> None:
    mapping[key] = mapping.get(key, 0) + amount
    if mapping[key] < 0:
        fail(f"negative reconstructed balance for {key}")


def write_report(report: dict[str, object], output: str | None) -> None:
    encoded = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if output is None:
        print(encoded, end="")
        return

    destination = pathlib.Path(output)
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(
        dir=destination.parent, prefix=f".{destination.name}.", suffix=".tmp"
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as report_file:
            report_file.write(encoded)
            report_file.flush()
            os.fsync(report_file.fileno())
        os.replace(temporary, destination)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise
    print(
        f"[base-snapshot] wrote block-pinned evidence to {destination}",
        file=sys.stderr,
    )


def all_logs(block_number: int) -> list[dict[str, object]]:
    step = int(os.environ.get("BASE_RPC_LOG_RANGE", "2000"))
    if step < 1 or step > 2000:
        fail("BASE_RPC_LOG_RANGE must be from 1 through 2000")
    logs: list[dict[str, object]] = []
    page_count = 0
    last_end = SCAN_START_BLOCK - 1
    for page_count, start in enumerate(
        range(SCAN_START_BLOCK, block_number + 1, step), start=1
    ):
        end = min(start + step - 1, block_number)
        page = rpc(
            "eth_getLogs",
            [{"address": PROXY, "fromBlock": hex(start), "toBlock": hex(end)}],
        )
        if not isinstance(page, list):
            fail("eth_getLogs returned a non-list result")
        logs.extend(page)
        last_end = end
        if page_count % PROGRESS_EVERY_PAGES == 0:
            print(
                f"[base-snapshot] pages={page_count} "
                f"blocks={SCAN_START_BLOCK}-{end} logs={len(logs)}",
                file=sys.stderr,
                flush=True,
            )
    if page_count and page_count % PROGRESS_EVERY_PAGES != 0:
        print(
            f"[base-snapshot] pages={page_count} "
            f"blocks={SCAN_START_BLOCK}-{last_end} logs={len(logs)}",
            file=sys.stderr,
            flush=True,
        )
    logs.sort(
        key=lambda item: (
            int(item["blockNumber"], 16),
            int(item["transactionIndex"], 16),
            int(item["logIndex"], 16),
        )
    )
    return logs


def call_uint(target: str, selector: str, block_tag: str, address: str | None = None) -> int:
    data = selector
    if address:
        data += address[2:].lower().rjust(64, "0")
    result = rpc("eth_call", [{"to": target, "data": data}, block_tag])
    if not isinstance(result, str):
        fail("eth_call returned a non-string result")
    return int(result, 16)


def call_raw(target: str, data: str, block_tag: str) -> str:
    result = rpc("eth_call", [{"to": target, "data": data}, block_tag])
    if not isinstance(result, str):
        fail("eth_call returned a non-string result")
    return result


def stored_league(league_id: int, block_tag: str) -> dict[str, object]:
    data = "0x45516aaa" + league_id.to_bytes(32, "big").hex()
    raw = call_raw(PROXY, data, block_tag)
    tuple_base_bytes = word(raw, 0)
    tuple_base_word = tuple_base_bytes // 32
    if tuple_base_bytes % 32 != 0:
        fail("getLeague returned an unaligned tuple offset")
    return {
        "id": word(raw, tuple_base_word),
        "pool": word(raw, tuple_base_word + 1),
        "players": address_array(raw, tuple_base_word + 2, tuple_base_bytes),
        "status": word(raw, tuple_base_word + 3),
    }


def reconcile(logs: list[dict[str, object]]) -> dict[str, object]:
    leagues: dict[int, dict[str, object]] = {}
    pending_seeds: dict[int, tuple[int, str]] = {}
    claimables: dict[str, int] = {}
    referrals: dict[str, int] = {}
    nonces: dict[str, int] = {}
    total_claimable = 0
    referral_pool = 0
    active_pool = 0
    counts = {name: 0 for name in TOPICS}

    for log in logs:
        topic = log["topics"][0].lower()
        data = log["data"]
        if topic == TOPICS["created"]:
            counts["created"] += 1
            league = topic_uint(log, 1)
            owner = topic_address(log, 2)
            if league in leagues:
                fail(f"duplicate LeagueCreated for league {league}")
            seed, seed_transaction = pending_seeds.pop(league, (0, ""))
            transaction = str(log.get("transactionHash", "")).lower()
            if seed_transaction and seed_transaction != transaction:
                fail(f"LeagueSeeded and LeagueCreated transactions differ for league {league}")
            leagues[league] = {
                "owner": owner,
                "pool": seed,
                "players": [],
                "contributions": {},
                "status": 0,
            }
            add(nonces, owner, 1)
        elif topic == TOPICS["seeded"]:
            counts["seeded"] += 1
            league = topic_uint(log, 1)
            amount = word(data, 0)
            transaction = str(log.get("transactionHash", "")).lower()
            if not transaction:
                fail("LeagueSeeded log is missing its transaction hash")
            if league in leagues or league in pending_seeds:
                fail(f"unexpected duplicate or late LeagueSeeded for league {league}")
            pending_seeds[league] = (amount, transaction)
            active_pool += amount
        elif topic == TOPICS["applied"]:
            counts["applied"] += 1
            league = topic_uint(log, 1)
            player = topic_address(log, 2)
            amount = word(data, 1)
            leagues[league]["pool"] += amount
            leagues[league]["players"].append(player)
            leagues[league]["contributions"][player] = amount
            active_pool += amount
            add(nonces, player, 1)
        elif topic == TOPICS["distributed"]:
            counts["distributed"] += 1
            league = topic_uint(log, 1)
            players = address_array(data, 0)
            amounts = uint_array(data, 1)
            if len(players) != len(amounts):
                fail("PrizeDistributed array lengths differ")
            for player, amount in zip(players, amounts, strict=True):
                add(claimables, player, amount)
                total_claimable += amount
            active_pool -= leagues[league]["pool"]
            leagues[league]["status"] = 1
        elif topic == TOPICS["claimed"]:
            counts["claimed"] += 1
            player = topic_address(log, 1)
            amount = word(data, 0)
            add(claimables, player, -amount)
            total_claimable -= amount
        elif topic == TOPICS["referral_accrued"]:
            counts["referral_accrued"] += 1
            referrer = topic_address(log, 2)
            amount = word(data, 0)
            add(referrals, referrer, amount)
            referral_pool += amount
        elif topic == TOPICS["referral_claimed"]:
            counts["referral_claimed"] += 1
            referrer = topic_address(log, 1)
            amount = word(data, 0)
            add(referrals, referrer, -amount)
            referral_pool -= amount
        elif topic == TOPICS["cancelled"]:
            counts["cancelled"] += 1
            league = topic_uint(log, 1)
            refunded = word(data, 0)
            reconstructed_refund = 0
            for player, contribution in leagues[league]["contributions"].items():
                add(claimables, player, contribution)
                reconstructed_refund += contribution
            if reconstructed_refund != refunded:
                fail("LeagueCancelled total differs from participant contributions")
            total_claimable += refunded
            active_pool -= leagues[league]["pool"]
            leagues[league]["status"] = 2

    if pending_seeds:
        fail("LeagueSeeded has no later LeagueCreated in the same history")
    if sorted(leagues) != list(range(1, len(leagues) + 1)):
        fail("LeagueCreated history is not contiguous from league 1")
    if min(total_claimable, referral_pool, active_pool) < 0:
        fail("reconstructed aggregate became negative")
    return {
        "total_claimable": total_claimable,
        "referral_pool": referral_pool,
        "active_prizepool": active_pool,
        "claimables": claimables,
        "referrals": referrals,
        "nonces": nonces,
        "leagues": leagues,
        "event_counts": counts,
    }


def main() -> None:
    output = None
    if len(sys.argv) == 3 and sys.argv[1] == "--output":
        output = sys.argv[2]
    elif len(sys.argv) != 1:
        fail("usage: snapshot-base-mainnet.py [--output PATH]")

    block_number = int(os.environ["BASE_FORK_BLOCK"])
    block_hash = os.environ["BASE_FORK_BLOCK_HASH"].lower()
    block_tag = hex(block_number)
    chain_id = rpc("eth_chainId", [])
    if not isinstance(chain_id, str) or int(chain_id, 16) != 8453:
        fail("RPC chain id is not Base mainnet 8453")
    block = rpc("eth_getBlockByNumber", [block_tag, False])
    if not isinstance(block, dict) or block.get("hash", "").lower() != block_hash:
        fail("pinned block hash does not match")
    implementation_code = rpc("eth_getCode", [IMPLEMENTATION, block_tag])
    if not isinstance(implementation_code, str) or implementation_code == "0x":
        fail("implementation has no code at the pinned block")
    implementation_code_hash = rpc("web3_sha3", [implementation_code])
    if (
        not isinstance(implementation_code_hash, str)
        or not implementation_code_hash.startswith("0x")
        or len(implementation_code_hash) != 66
    ):
        fail("implementation code hash is unavailable")

    logs = all_logs(block_number)
    result = reconcile(logs)
    observed = {
        "total_claimable": call_uint(PROXY, "0x4838ed19", block_tag),
        "referral_pool": call_uint(PROXY, "0x1e4df938", block_tag),
        "active_prizepool": call_uint(PROXY, "0x5c9d6f69", block_tag),
    }
    for key, value in observed.items():
        if result[key] != value:
            fail(f"event reconstruction differs from {key} storage")

    for address, value in result["claimables"].items():
        if call_uint(PROXY, "0xa583024b", block_tag, address) != value:
            fail(f"claimable mapping differs for {address}")
    for address, value in result["referrals"].items():
        if call_uint(PROXY, "0x5e2d7a28", block_tag, address) != value:
            fail(f"referral mapping differs for {address}")
    for address, value in result["nonces"].items():
        if call_uint(PROXY, "0x2d0335ab", block_tag, address) != value:
            fail(f"nonce mapping differs for {address}")

    expected_next = max(result["leagues"], default=0) + 1
    observed_next = call_uint(PROXY, "0x3c5abe80", block_tag)
    if observed_next != expected_next:
        fail("nextLeagueId differs from event history")
    active_from_leagues = 0
    league_report = []
    for league_id, league in sorted(result["leagues"].items()):
        stored = stored_league(league_id, block_tag)
        if stored["id"] != league_id:
            fail(f"stored league id differs for {league_id}")
        if stored["pool"] != league["pool"]:
            fail(f"stored league pool differs for {league_id}")
        if stored["status"] != league["status"]:
            fail(f"stored league status differs for {league_id}")
        if stored["players"] != league["players"]:
            fail(f"stored league players differ for {league_id}")
        for player in league["players"]:
            membership_data = (
                "0x50f96cf3"
                + league_id.to_bytes(32, "big").hex()
                + int(player, 16).to_bytes(32, "big").hex()
            )
            if int(call_raw(PROXY, membership_data, block_tag), 16) != 1:
                fail(f"player membership differs for league {league_id}: {player}")
        if league["status"] == 0:
            active_from_leagues += league["pool"]
        league_report.append(
            {
                "id": league_id,
                "owner": league["owner"],
                "pool": str(league["pool"]),
                "status": league["status"],
                "players": league["players"],
                "participant_count": len(league["players"]),
                "contributions": {
                    address: str(amount)
                    for address, amount in sorted(league["contributions"].items())
                },
            }
        )
    if active_from_leagues != observed["active_prizepool"]:
        fail("active league pools do not sum to activePrizepool")

    known_claim = "0x5ff9194320ca6c455f9c211305f31f4ec058952f"
    known_referral = "0x0430575fe0e27a150ac952cf2304d3ebfb98b929"
    known = {
        "claimable": call_uint(PROXY, "0xa583024b", block_tag, known_claim),
        "claim_nonce": call_uint(PROXY, "0x2d0335ab", block_tag, known_claim),
        "referral": call_uint(PROXY, "0x5e2d7a28", block_tag, known_referral),
        "referral_nonce": call_uint(PROXY, "0x2d0335ab", block_tag, known_referral),
    }
    if result["claimables"].get(known_claim, 0) != known["claimable"]:
        fail("known claimable does not match event reconstruction")
    if result["referrals"].get(known_referral, 0) != known["referral"]:
        fail("known referral does not match event reconstruction")
    if result["nonces"].get(known_claim, 0) != known["claim_nonce"]:
        fail("known claim nonce does not match event reconstruction")
    if result["nonces"].get(known_referral, 0) != known["referral_nonce"]:
        fail("known referral nonce does not match event reconstruction")

    balance = call_uint(USDC, "0x70a08231", block_tag, PROXY)
    liabilities = sum(observed.values())
    if balance < liabilities:
        fail("USDC balance is below reconstructed liabilities")
    report = {
        "evidence": {
            "schema": "leaguefun/base-mainnet-baseline/v1",
            "scope": "historical_block_pinned_snapshot",
            "note": "This report describes the selected immutable block, not current chain state.",
            "proxy": PROXY,
            "implementation": IMPLEMENTATION,
            "implementation_code_hash": implementation_code_hash.lower(),
            "payment_token": USDC,
            "gateway_fixture": GATEWAY_FIXTURE,
            "gateway_fixture_git_blob": GATEWAY_FIXTURE_BLOB,
            "interface_fixture": INTERFACE_FIXTURE,
            "interface_fixture_git_blob": INTERFACE_FIXTURE_BLOB,
        },
        "chain_id": 8453,
        "block": block_number,
        "block_hash": block_hash,
        "from_block": SCAN_START_BLOCK,
        "log_count": len(logs),
        "event_counts": result["event_counts"],
        "next_league_id": observed_next,
        "active_league_count": sum(
            1 for league in result["leagues"].values() if league["status"] == 0
        ),
        "leagues": league_report,
        "claimables": {
            address: str(amount)
            for address, amount in sorted(result["claimables"].items())
        },
        "referrals": {
            address: str(amount)
            for address, amount in sorted(result["referrals"].items())
        },
        "nonces": {
            address: str(amount)
            for address, amount in sorted(result["nonces"].items())
        },
        "liabilities": {key: str(value) for key, value in observed.items()},
        "usdc_balance": str(balance),
        "excess": str(balance - liabilities),
        "known_state": {key: str(value) for key, value in known.items()},
    }
    write_report(report, output)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, SnapshotError) as error:
        print(f"[base-snapshot] FAIL: {error}", file=sys.stderr)
        raise SystemExit(1) from None
