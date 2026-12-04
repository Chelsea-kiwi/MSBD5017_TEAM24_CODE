"""Shared fixtures for the blockchain tests."""

from __future__ import annotations

import csv
import json
from pathlib import Path

import pytest

from blockchain.schemas.backtest_schema import (
    DAILY_VALUE_FIELDS,
    SUMMARY_FIELDS,
    TRADE_FILL_FIELDS,
    load_report_from_results,
)

CONFIG = {
    "mode": "all",
    "data_dir": "data",
    "start_date": "2026-05-01",
    "end_date": "2026-05-02",
    "initial_cash": 10000,
    "commission_rate": 0.001,
    "slippage_rate": 0.0005,
    "ma_short": 10,
    "ma_long": 30,
    "momentum_days": 20,
    "switch_threshold": 0.005,
}

SUMMARY_ROWS = [
    {
        "mode": "ma",
        "start_date": "2026-05-01",
        "end_date": "2026-05-02",
        "days": 2,
        "initial_cash_usdt": 10000,
        "ending_equity_usdt": 10010.5,
        "total_return": 0.00105,
        "annualized_sharpe": 1.5,
        "max_drawdown": 0.01,
        "fill_count": 1,
    },
    {
        "mode": "buy_hold",
        "start_date": "2026-05-01",
        "end_date": "2026-05-02",
        "days": 2,
        "initial_cash_usdt": 10000,
        "ending_equity_usdt": 9990,
        "total_return": -0.001,
        "annualized_sharpe": None,
        "max_drawdown": 0.02,
        "fill_count": 1,
    },
    {
        "mode": "momentum",
        "start_date": "2026-05-01",
        "end_date": "2026-05-02",
        "days": 2,
        "initial_cash_usdt": 10000,
        "ending_equity_usdt": 10000,
        "total_return": 0,
        "annualized_sharpe": 0,
        "max_drawdown": 0,
        "fill_count": 0,
    },
]

FILL_ROWS = [
    {
        "mode": "ma",
        "sleeve": "ma",
        "symbol": "BTCUSDT",
        "signal_date": "2026-05-01",
        "fill_date": "2026-05-02",
        "side": "BUY",
        "quantity": 0.1,
        "open_price": 100,
        "fill_price": 100.1,
        "notional_usdt": 10.01,
        "commission_usdt": 0.01,
    },
    {
        "mode": "buy_hold",
        "sleeve": "buy_hold",
        "symbol": "ETHUSDT",
        "signal_date": "",
        "fill_date": "2026-05-01",
        "side": "BUY",
        "quantity": 2,
        "open_price": 2000,
        "fill_price": 2002,
        "notional_usdt": 4004,
        "commission_usdt": 4.004,
    },
]

DAILY_ROWS = [
    {
        "mode": "ma",
        "date": "2026-05-01",
        "cash_usdt": 5000,
        "market_value_usdt": 5000,
        "equity_usdt": 10000,
    },
    {
        "mode": "ma",
        "date": "2026-05-02",
        "cash_usdt": 4999,
        "market_value_usdt": 5011.5,
        "equity_usdt": 10010.5,
    },
    {
        "mode": "buy_hold",
        "date": "2026-05-01",
        "cash_usdt": 4995.5,
        "market_value_usdt": 4995.5,
        "equity_usdt": 9991,
    },
    {
        "mode": "buy_hold",
        "date": "2026-05-02",
        "cash_usdt": 4995.5,
        "market_value_usdt": 4994.5,
        "equity_usdt": 9990,
    },
    {
        "mode": "momentum",
        "date": "2026-05-01",
        "cash_usdt": 10000,
        "market_value_usdt": 0,
        "equity_usdt": 10000,
    },
    {
        "mode": "momentum",
        "date": "2026-05-02",
        "cash_usdt": 10000,
        "market_value_usdt": 0,
        "equity_usdt": 10000,
    },
]


def write_csv(path: Path, fieldnames: tuple[str, ...], rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            writer.writerow({name: "" if row.get(name) is None else row[name] for name in fieldnames})


def write_results(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "effective_config.json").write_text(
        json.dumps(CONFIG, indent=2) + "\n", encoding="utf-8"
    )
    write_csv(directory / "summary.csv", SUMMARY_FIELDS, SUMMARY_ROWS)
    write_csv(directory / "trade_fills.csv", TRADE_FILL_FIELDS, FILL_ROWS)
    write_csv(directory / "daily_net_value.csv", DAILY_VALUE_FIELDS, DAILY_ROWS)
    return directory


@pytest.fixture
def results_dir(tmp_path: Path) -> Path:
    return write_results(tmp_path / "results")


@pytest.fixture
def report_dict(results_dir: Path) -> dict:
    return load_report_from_results(results_dir)
