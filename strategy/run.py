"""Run the configured portfolios and write auditable CSV results."""

import argparse
import csv
from dataclasses import asdict, fields
from datetime import date, timedelta
import json
import math
from pathlib import Path
from statistics import mean, stdev

from .engine import (
    Bar, DailyValue, Fill, LEGACY_MODES, MODE_SLEEVES, ROLLING_VOL_SLEEVE,
    RSI_MODE, RSI_WARMUP_DAYS, SYMBOLS, run_portfolio,
)


DEFAULT_CONFIG = Path(__file__).with_name("config.json")
SUMMARY_FIELDS = (
    "mode", "start_date", "end_date", "days", "initial_cash_usdt",
    "ending_equity_usdt", "total_return", "annualized_sharpe", "max_drawdown",
    "fill_count",
)


def load_config(path, mode_override):
    defaults = json.loads(DEFAULT_CONFIG.read_text(encoding="utf-8"))
    config = json.loads(path.read_text(encoding="utf-8")) if path else {}
    if not isinstance(config, dict):
        raise ValueError("Configuration must be a JSON object")
    unknown = config.keys() - defaults.keys()
    if unknown:
        raise ValueError(f"Unknown configuration keys: {', '.join(sorted(unknown))}")
    config = defaults | config
    if mode_override:
        config["mode"] = mode_override
    if config["mode"] not in ("all", *MODE_SLEEVES):
        raise ValueError(f"Unknown mode: {config['mode']!r}")
    if not isinstance(config["data_dir"], str) or not config["data_dir"].strip():
        raise ValueError("data_dir must be a nonempty path string")

    for key in ("start_date", "end_date"):
        value = config[key]
        if not isinstance(value, str):
            raise ValueError(f"{key} must be a date in YYYY-MM-DD format")
        config[key] = date.fromisoformat(value)
        if config[key].isoformat() != value:
            raise ValueError(f"{key} must be a date in YYYY-MM-DD format")
    if config["end_date"] < config["start_date"]:
        raise ValueError("end_date must be on or after start_date")

    for key in ("ma_short", "ma_long", "momentum_days", "rolling_volatility_median_days"):
        if type(config[key]) is not int or config[key] < 1:
            raise ValueError(f"{key} must be a positive integer")
    if type(config["rolling_volatility_return_days"]) is not int or config["rolling_volatility_return_days"] < 2:
        raise ValueError("rolling_volatility_return_days must be an integer >= 2")
    if config["ma_short"] >= config["ma_long"]:
        raise ValueError("ma_short must be less than ma_long")

    for key in ("initial_cash", "commission_rate", "slippage_rate"):
        value = config[key]
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError(f"{key} must be a finite number")
    if config["initial_cash"] <= 0:
        raise ValueError("initial_cash must be positive")
    for key in ("commission_rate", "slippage_rate"):
        if not 0 <= config[key] < 1:
            raise ValueError(f"{key} must be a fractional rate between 0 (inclusive) and 1 (exclusive)")
    return config


def read_market(config, modes):
    sleeves = {sleeve for mode in modes for sleeve in MODE_SLEEVES[mode]}
    history_days = []
    if sleeves & {"ma", ROLLING_VOL_SLEEVE}:
        history_days.append(config["ma_long"])
    if sleeves & {"momentum", ROLLING_VOL_SLEEVE}:
        history_days.append(config["momentum_days"] + 1)
    if ROLLING_VOL_SLEEVE in sleeves:
        history_days.append(
            config["rolling_volatility_return_days"] + config["rolling_volatility_median_days"] + 1
        )
    if RSI_MODE in sleeves:
        history_days.append(RSI_WARMUP_DAYS)
    first = config["start_date"] - timedelta(days=max(history_days, default=0))
    last = config["end_date"]
    expected_days = [first + timedelta(days=offset) for offset in range((last - first).days + 1)]

    market = {}
    for symbol in SYMBOLS:
        path = Path(config["data_dir"]) / f"{symbol}_1d.csv"
        available = {}
        with path.open(newline="", encoding="utf-8-sig") as file:
            reader = csv.DictReader(file)
            if reader.fieldnames is None or not {"date", "open", "close"}.issubset(reader.fieldnames):
                raise ValueError(f"{path} must have date, open and close columns")
            for row in reader:
                try:
                    day = date.fromisoformat(row["date"])
                    if not first <= day <= last:
                        continue
                    prices = float(row["open"]), float(row["close"])
                    if any(not math.isfinite(price) or price <= 0 for price in prices):
                        raise ValueError("prices must be positive and finite")
                    if day in available:
                        raise ValueError(f"duplicate date {day}")
                    available[day] = Bar(day, *prices)
                except (TypeError, ValueError) as exc:
                    raise ValueError(f"{path}:{reader.line_num}: {exc}") from exc

        missing = [day for day in expected_days if day not in available]
        if missing:
            raise ValueError(f"{path} is missing {len(missing)} required day(s), first missing {missing[0]}")
        market[symbol] = [available[day] for day in expected_days]

    return market


def summarize(mode, daily_values, fills, initial_cash):
    previous = initial_cash
    peak = initial_cash
    returns = []
    max_drawdown = 0.0
    for value in daily_values:
        returns.append(value.equity_usdt / previous - 1)
        previous = value.equity_usdt
        peak = max(peak, value.equity_usdt)
        max_drawdown = max(max_drawdown, 1 - value.equity_usdt / peak)
    volatility = stdev(returns) if len(returns) > 1 else 0.0
    sharpe = math.sqrt(365) * mean(returns) / volatility if volatility > 0 else None
    return {
        "mode": mode,
        "start_date": daily_values[0].date,
        "end_date": daily_values[-1].date,
        "days": len(daily_values),
        "initial_cash_usdt": initial_cash,
        "ending_equity_usdt": previous,
        "total_return": previous / initial_cash - 1,
        "annualized_sharpe": sharpe,
        "max_drawdown": max_drawdown,
        "fill_count": len(fills),
    }


def write_csv(path, fieldnames, rows):
    with path.open("w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, help="JSON overrides for strategy/config.json")
    parser.add_argument("--mode", choices=("all", *MODE_SLEEVES), help="override the configured mode")
    parser.add_argument("--output-dir", type=Path, default=Path("results"), help="default: results")
    args = parser.parse_args()

    try:
        config = load_config(args.config, args.mode)
        modes = LEGACY_MODES if config["mode"] == "all" else (config["mode"],)
        market = read_market(config, modes)
        summaries, fill_rows, daily_rows = [], [], []
        for mode in modes:
            daily, fills = run_portfolio(mode, market, config)
            summaries.append(summarize(mode, daily, fills, config["initial_cash"]))
            fill_rows.extend({"mode": mode, **asdict(fill)} for fill in fills)
            daily_rows.extend({"mode": mode, **asdict(value)} for value in daily)

        args.output_dir.mkdir(parents=True, exist_ok=True)
        write_csv(args.output_dir / "trade_fills.csv", ["mode", *(f.name for f in fields(Fill))], fill_rows)
        write_csv(args.output_dir / "daily_net_value.csv", ["mode", *(f.name for f in fields(DailyValue))], daily_rows)
        write_csv(args.output_dir / "summary.csv", SUMMARY_FIELDS, summaries)
        (args.output_dir / "effective_config.json").write_text(
            json.dumps(config, default=str, indent=2) + "\n", encoding="utf-8",
        )
    except (OSError, OverflowError, ValueError, RuntimeError) as exc:
        parser.exit(1, f"Backtest failed: {exc}\n")

    print(f"Wrote {len(summaries)} backtest(s) to {args.output_dir.resolve()}")


if __name__ == "__main__":
    main()
