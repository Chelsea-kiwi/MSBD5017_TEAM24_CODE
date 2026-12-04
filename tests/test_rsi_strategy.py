import csv
from datetime import date, timedelta
import json
from pathlib import Path
import subprocess
import sys

import pytest

from strategy import engine
from strategy.run import DEFAULT_CONFIG, load_config, read_market


MODE = "rsi14_mean_reversion_v1"
PROJECT_ROOT = Path(__file__).resolve().parents[1]
START = date(2026, 5, 1)


@pytest.mark.parametrize(
    ("closes", "expected"),
    [(range(1, 16), 100), (range(15, 0, -1), 0), ([10] * 15, 50)],
)
def test_rsi_first_value_needs_fourteen_changes(closes, expected):
    rsi = engine.WilderRSI14()
    values = [rsi.update(close) for close in closes]
    assert values == [None] * 14 + [expected]


def test_rsi_smooths_the_seeded_averages():
    rsi = engine.WilderRSI14()
    for close in range(100, 114):
        rsi.update(close)
    assert rsi.update(112) == pytest.approx(92.857142857)
    assert rsi.update(111) == pytest.approx(86.224489796)


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ([50, 29, 28, 36, 71, 69, 64], ["low", "high"]),
        ([30, 70, 29, 35, 29, 71, 65, 71], ["low", "high"]),
        ([71, 29, 71, 29], ["high", "low", "high", "low"]),
        ([29, 36, 29, 71, 64, 71], ["low", "low", "high", "high"]),
    ],
)
def test_rsi_emits_once_when_entering_each_extreme(values, expected):
    state = None
    signals = []
    for value in values:
        next_state = engine.rsi_state(state, value)
        if next_state is not None and next_state != state:
            signals.append(next_state)
        state = next_state
    assert signals == expected


def test_last_warmup_signal_fills_at_first_open_and_high_exits_next_day():
    config = load_config(None, MODE)
    config["end_date"] = START + timedelta(days=2)

    closes = [100] * 29 + [99, 109, 109, 109]
    market = {
        symbol: [
            engine.Bar(START + timedelta(days=index - 30), 100 + index, close)
            for index, close in enumerate(symbol_closes)
        ]
        for symbol, symbol_closes in zip(engine.SYMBOLS, [closes, [100] * 33], strict=True)
    }
    daily, fills = engine.run_portfolio(MODE, market, config)
    assert [value.date for value in daily] == [START + timedelta(days=i) for i in range(3)]
    assert [(fill.symbol, fill.side, fill.signal_date, fill.fill_date) for fill in fills] == [
        ("BTCUSDT", "BUY", START - timedelta(days=1), START),
        ("BTCUSDT", "SELL", START, START + timedelta(days=1)),
    ]
    buy, sell = fills
    assert buy.open_price == 130
    assert sell.open_price == 131
    assert buy.fill_price == pytest.approx(130 * 1.0005)
    assert sell.fill_price == pytest.approx(131 * 0.9995)
    assert buy.notional_usdt + buy.commission_usdt == pytest.approx(5000)
    assert daily[0].cash_usdt == pytest.approx(5000)
    assert sell.quantity == pytest.approx(buy.quantity)


def test_old_warmup_signal_does_not_fill_or_repeat_when_scoring_starts():
    config = load_config(None, MODE)
    config["end_date"] = START + timedelta(days=1)
    closes = [100] * 28 + [99, 98, 97, 96]
    bars = [
        engine.Bar(START + timedelta(days=index - 30), close, close)
        for index, close in enumerate(closes)
    ]
    daily, fills = engine.run_portfolio(MODE, dict.fromkeys(engine.SYMBOLS, bars), config)
    assert fills == []
    assert [value.equity_usdt for value in daily] == [10000, 10000]


def test_rsi_requires_all_thirty_warmup_days(tmp_path):
    config = load_config(None, MODE)
    config.update(data_dir=str(tmp_path), end_date=START)
    for symbol in engine.SYMBOLS:
        with (tmp_path / f"{symbol}_1d.csv").open("w", newline="") as file:
            writer = csv.writer(file)
            writer.writerow(["date", "open", "close"])
            writer.writerows((START - timedelta(days=days_back), 100, 100) for days_back in range(29, -1, -1))
    with pytest.raises(ValueError, match="missing 1 required day.*2026-04-01"):
        read_market(config, [MODE])


def test_cli_writes_a_single_184_day_rsi_run_with_existing_config_keys(tmp_path):
    result = subprocess.run(
        [sys.executable, "-m", "strategy.run", "--mode", MODE, "--output-dir", str(tmp_path)],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    with (tmp_path / "summary.csv").open(newline="") as file:
        summary, = csv.DictReader(file)
    assert (summary["mode"], summary["days"]) == (MODE, "184")
    effective_config = json.loads((tmp_path / "effective_config.json").read_text())
    assert effective_config.keys() == json.loads(DEFAULT_CONFIG.read_text()).keys()
