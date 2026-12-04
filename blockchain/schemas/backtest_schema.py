"""Canonical representation of a Backtesting result bundle.

The blockchain stores only a SHA-256 fingerprint, so the fingerprint must be
reproducible by an independent verifier. This module defines the canonical
report schema and the normalization rules used before hashing:

* JSON object keys are sorted by the encoder;
* numeric values become canonical decimal strings (no exponent, no trailing
  zeros, negative zero becomes ``0``);
* dates must be strict ``YYYY-MM-DD`` strings;
* row order inside ``trade_fills`` and ``daily_net_value`` is preserved and is
  part of the fingerprint;
* ``run_id``, submitter address and block timestamp are chain metadata and are
  deliberately *not* part of the report fingerprint.

``load_report_from_results`` reads the files produced by ``strategy.run``
without modifying the Backtesting module.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal, InvalidOperation
import csv
import json
import math
import re
from pathlib import Path
from typing import Any, Mapping, NoReturn, Sequence

SCHEMA_VERSION = "1.0"

SUMMARY_FIELDS = (
    "mode",
    "start_date",
    "end_date",
    "days",
    "initial_cash_usdt",
    "ending_equity_usdt",
    "total_return",
    "annualized_sharpe",
    "max_drawdown",
    "fill_count",
)

TRADE_FILL_FIELDS = (
    "mode",
    "sleeve",
    "symbol",
    "signal_date",
    "fill_date",
    "side",
    "quantity",
    "open_price",
    "fill_price",
    "notional_usdt",
    "commission_usdt",
)

DAILY_VALUE_FIELDS = (
    "mode",
    "date",
    "cash_usdt",
    "market_value_usdt",
    "equity_usdt",
)

STRATEGY_FIELDS = ("summary", "trade_fills", "daily_net_value")
TOP_LEVEL_FIELDS = ("schema_version", "config", "strategies")

# Marketplace split: a seeker may see the performance summary and equity curve,
# but never the strategy config or the trade-by-trade fills (which would leak
# the strategy's parameters and rules).
PUBLIC_STRATEGY_FIELDS = ("summary", "daily_net_value")
PRIVATE_STRATEGY_FIELDS = ("trade_fills",)

_NUMBER_RE = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z")
_RUN_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,128}\Z")

# Bounds that keep Decimal formatting from being abused by pathological input.
_MAX_NUMBER_TEXT = 1000
_MAX_EXPONENT = 1000
_MAX_DIGITS = 1000


class ReportValidationError(ValueError):
    """Raised when a backtest report does not match the canonical schema."""


def _fail(path: str, message: str) -> NoReturn:
    raise ReportValidationError(f"{path}: {message}")


def _require_mapping(value: Any, path: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        _fail(path, "must be a JSON object")
    return value


def _require_sequence(value: Any, path: str) -> Sequence[Any]:
    if isinstance(value, (str, bytes, bytearray)) or not isinstance(value, Sequence):
        _fail(path, "must be a JSON array")
    return value


def _check_keys(mapping: Mapping[str, Any], expected: Sequence[str], path: str) -> None:
    keys = set(mapping)
    if any(not isinstance(key, str) for key in keys):
        _fail(path, "object keys must be strings")
    missing = set(expected) - keys
    extra = keys - set(expected)
    if missing:
        _fail(path, f"missing field(s): {', '.join(sorted(missing))}")
    if extra:
        _fail(path, f"unknown field(s): {', '.join(sorted(extra))}")


def _text(value: Any, path: str, *, max_length: int = 256) -> str:
    if not isinstance(value, str):
        _fail(path, "must be a string")
    if not value or value != value.strip():
        _fail(path, "must be a non-empty string without surrounding whitespace")
    if len(value) > max_length:
        _fail(path, f"must be at most {max_length} characters")
    if any(ord(character) < 32 for character in value):
        _fail(path, "must not contain control characters")
    return value


def validate_run_id(value: Any) -> str:
    """Validate and return a Run ID.

    Run IDs are also used as report file names by the registration CLI, so the
    accepted character set is intentionally conservative.
    """

    if not isinstance(value, str):
        _fail("run_id", "must be a string")
    if not _RUN_ID_RE.fullmatch(value):
        _fail(
            "run_id",
            "must contain only letters, digits, '.', '_', ':' or '-' and be at most 128 characters",
        )
    return value


def _canonical_decimal(number: Decimal) -> str:
    """Render a finite Decimal without exponent or insignificant zeros."""

    if not number.is_finite():
        raise ValueError("number must be finite")
    if number == 0:
        return "0"

    sign, digits, exponent = number.as_tuple()
    digits = list(digits)
    while len(digits) > 1 and digits[-1] == 0:
        digits.pop()
        exponent += 1

    if digits == [0]:
        return "0"
    if len(digits) > _MAX_DIGITS or abs(exponent) > _MAX_EXPONENT:
        raise ValueError("number is outside the supported range")

    return format(Decimal((sign, tuple(digits), exponent)), "f")


def _parse_decimal(value: Any, path: str, *, nullable: bool = False) -> Decimal | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        if nullable:
            return None
        _fail(path, "must be a finite number")

    if isinstance(value, bool):
        _fail(path, "must be a number, not a boolean")
    if isinstance(value, Decimal):
        number = value
    elif isinstance(value, int):
        number = Decimal(value)
    elif isinstance(value, float):
        if not math.isfinite(value):
            _fail(path, "must be a finite number")
        number = Decimal(repr(value))
    elif isinstance(value, str):
        text = value.strip()
        if len(text) > _MAX_NUMBER_TEXT or not _NUMBER_RE.fullmatch(text):
            _fail(path, "must be a finite decimal number")
        try:
            number = Decimal(text)
        except InvalidOperation:
            _fail(path, "must be a finite decimal number")
    else:
        _fail(path, "must be a number")

    if not number.is_finite():
        _fail(path, "must be a finite number")
    return number


def _number(value: Any, path: str, *, nullable: bool = False) -> str | None:
    number = _parse_decimal(value, path, nullable=nullable)
    if number is None:
        return None
    try:
        return _canonical_decimal(number)
    except ValueError:
        _fail(path, "number is outside the supported range")


def _positive_number(value: Any, path: str) -> str:
    number = _parse_decimal(value, path)
    assert number is not None
    if number <= 0:
        _fail(path, "must be positive")
    try:
        return _canonical_decimal(number)
    except ValueError:
        _fail(path, "number is outside the supported range")


def _nonnegative_number(value: Any, path: str) -> str:
    number = _parse_decimal(value, path)
    assert number is not None
    if number < 0:
        _fail(path, "must be zero or positive")
    try:
        return _canonical_decimal(number)
    except ValueError:
        _fail(path, "number is outside the supported range")


def _integer(value: Any, path: str, *, minimum: int = 0) -> str:
    number = _parse_decimal(value, path)
    assert number is not None
    if number != number.to_integral_value():
        _fail(path, "must be an integer")
    if number < minimum:
        _fail(path, f"must be at least {minimum}")
    try:
        return _canonical_decimal(number)
    except ValueError:
        _fail(path, "number is outside the supported range")


def _canonical_date(value: Any, path: str, *, nullable: bool = False) -> str | None:
    if value is None:
        if nullable:
            return None
        _fail(path, "must be an ISO date")
    if not isinstance(value, str):
        _fail(path, "must be an ISO date string")

    text = value.strip()
    if not text:
        if nullable:
            return None
        _fail(path, "must be a non-empty ISO date")
    try:
        parsed = date.fromisoformat(text)
    except ValueError:
        _fail(path, "must use YYYY-MM-DD format")
    if parsed.isoformat() != text:
        _fail(path, "must use YYYY-MM-DD format")
    return text


def _canonical_config_value(value: Any, path: str) -> Any:
    """Normalize an arbitrary JSON-compatible configuration value."""

    if isinstance(value, Mapping):
        result = {}
        for key in sorted(value):
            if not isinstance(key, str):
                _fail(path, "object keys must be strings")
            result[key] = _canonical_config_value(value[key], f"{path}.{key}")
        return result
    if isinstance(value, (str, bytes, bytearray)):
        if not isinstance(value, str):
            _fail(path, "must be a string")
        return value
    if isinstance(value, Sequence) and not isinstance(value, str):
        return [
            _canonical_config_value(item, f"{path}[{index}]")
            for index, item in enumerate(value)
        ]
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float, Decimal)):
        return _number(value, path)
    _fail(path, f"unsupported value type {type(value).__name__}")


def _canonical_summary(row: Any, path: str) -> dict[str, str | None]:
    row = _require_mapping(row, path)
    _check_keys(row, SUMMARY_FIELDS, path)

    mode = _text(row["mode"], f"{path}.mode", max_length=128)
    start_date = _canonical_date(row["start_date"], f"{path}.start_date")
    end_date = _canonical_date(row["end_date"], f"{path}.end_date")
    assert start_date is not None and end_date is not None
    if end_date < start_date:
        _fail(f"{path}.end_date", "must be on or after start_date")

    max_drawdown = _nonnegative_number(row["max_drawdown"], f"{path}.max_drawdown")
    initial_cash = _positive_number(row["initial_cash_usdt"], f"{path}.initial_cash_usdt")

    return {
        "mode": mode,
        "start_date": start_date,
        "end_date": end_date,
        "days": _integer(row["days"], f"{path}.days", minimum=1),
        "initial_cash_usdt": initial_cash,
        "ending_equity_usdt": _nonnegative_number(
            row["ending_equity_usdt"], f"{path}.ending_equity_usdt"
        ),
        "total_return": _number(row["total_return"], f"{path}.total_return"),
        "annualized_sharpe": _number(
            row["annualized_sharpe"], f"{path}.annualized_sharpe", nullable=True
        ),
        "max_drawdown": max_drawdown,
        "fill_count": _integer(row["fill_count"], f"{path}.fill_count", minimum=0),
    }


def _canonical_fill(row: Any, path: str, strategy_mode: str) -> dict[str, str | None]:
    row = _require_mapping(row, path)
    _check_keys(row, TRADE_FILL_FIELDS, path)

    mode = _text(row["mode"], f"{path}.mode", max_length=128)
    if mode != strategy_mode:
        _fail(f"{path}.mode", f"must match strategy key {strategy_mode!r}")

    signal_date = _canonical_date(row["signal_date"], f"{path}.signal_date", nullable=True)
    fill_date = _canonical_date(row["fill_date"], f"{path}.fill_date")
    assert fill_date is not None
    if signal_date is not None and signal_date > fill_date:
        _fail(f"{path}.signal_date", "must be on or before fill_date")

    side = _text(row["side"], f"{path}.side", max_length=8)
    if side not in ("BUY", "SELL"):
        _fail(f"{path}.side", "must be BUY or SELL")

    return {
        "mode": mode,
        "sleeve": _text(row["sleeve"], f"{path}.sleeve", max_length=128),
        "symbol": _text(row["symbol"], f"{path}.symbol", max_length=128),
        "signal_date": signal_date,
        "fill_date": fill_date,
        "side": side,
        "quantity": _positive_number(row["quantity"], f"{path}.quantity"),
        "open_price": _positive_number(row["open_price"], f"{path}.open_price"),
        "fill_price": _positive_number(row["fill_price"], f"{path}.fill_price"),
        "notional_usdt": _positive_number(row["notional_usdt"], f"{path}.notional_usdt"),
        "commission_usdt": _nonnegative_number(
            row["commission_usdt"], f"{path}.commission_usdt"
        ),
    }


def _canonical_daily(row: Any, path: str, strategy_mode: str) -> dict[str, str]:
    row = _require_mapping(row, path)
    _check_keys(row, DAILY_VALUE_FIELDS, path)

    mode = _text(row["mode"], f"{path}.mode", max_length=128)
    if mode != strategy_mode:
        _fail(f"{path}.mode", f"must match strategy key {strategy_mode!r}")

    day = _canonical_date(row["date"], f"{path}.date")
    assert day is not None
    return {
        "mode": mode,
        "date": day,
        "cash_usdt": _number(row["cash_usdt"], f"{path}.cash_usdt"),
        "market_value_usdt": _number(row["market_value_usdt"], f"{path}.market_value_usdt"),
        "equity_usdt": _number(row["equity_usdt"], f"{path}.equity_usdt"),
    }


def _canonical_strategy(mode: str, strategy: Any, path: str) -> dict[str, Any]:
    strategy = _require_mapping(strategy, path)
    _check_keys(strategy, STRATEGY_FIELDS, path)

    summary = _canonical_summary(strategy["summary"], f"{path}.summary")
    if summary["mode"] != mode:
        _fail(f"{path}.summary.mode", f"must match strategy key {mode!r}")

    fills = _require_sequence(strategy["trade_fills"], f"{path}.trade_fills")
    daily = _require_sequence(strategy["daily_net_value"], f"{path}.daily_net_value")
    if not daily:
        _fail(f"{path}.daily_net_value", "must contain at least one daily value")

    canonical_fills = [
        _canonical_fill(row, f"{path}.trade_fills[{index}]", mode)
        for index, row in enumerate(fills)
    ]
    canonical_daily = [
        _canonical_daily(row, f"{path}.daily_net_value[{index}]", mode)
        for index, row in enumerate(daily)
    ]

    return {
        "summary": summary,
        "trade_fills": canonical_fills,
        "daily_net_value": canonical_daily,
    }


def canonicalize_report(report: Any) -> dict[str, Any]:
    """Validate ``report`` and return its canonical, JSON-ready form.

    The function is idempotent: passing an already-canonical report returns an
    equal structure. All numeric leaves are rendered as strings so that the
    later ``json.dumps`` step cannot reintroduce platform-dependent float
    formatting.
    """

    report = _require_mapping(report, "report")
    _check_keys(report, TOP_LEVEL_FIELDS, "report")

    version = _text(report["schema_version"], "report.schema_version", max_length=16)
    if version != SCHEMA_VERSION:
        _fail(
            "report.schema_version",
            f"must be {SCHEMA_VERSION!r}, got {version!r}",
        )

    config = _require_mapping(report["config"], "report.config")
    canonical_config = _canonical_config_value(config, "report.config")
    if not canonical_config:
        _fail("report.config", "must not be empty")

    strategies = _require_mapping(report["strategies"], "report.strategies")
    if not strategies:
        _fail("report.strategies", "must not be empty")

    canonical_strategies = {}
    for mode in sorted(strategies):
        if not isinstance(mode, str):
            _fail("report.strategies", "strategy keys must be strings")
        canonical_strategies[mode] = _canonical_strategy(
            mode, strategies[mode], f"report.strategies[{mode!r}]"
        )

    return {
        "schema_version": version,
        "config": canonical_config,
        "strategies": canonical_strategies,
    }


def _read_csv(path: Path, expected_fields: Sequence[str]) -> list[dict[str, str]]:
    try:
        with path.open("r", newline="", encoding="utf-8-sig") as handle:
            reader = csv.DictReader(handle)
            fieldnames = reader.fieldnames
            if fieldnames is None:
                raise ReportValidationError(f"{path}: missing CSV header")
            if len(fieldnames) != len(set(fieldnames)):
                raise ReportValidationError(f"{path}: duplicate CSV column name")
            missing = set(expected_fields) - set(fieldnames)
            extra = set(fieldnames) - set(expected_fields)
            if missing:
                raise ReportValidationError(
                    f"{path}: missing column(s): {', '.join(sorted(missing))}"
                )
            if extra:
                raise ReportValidationError(
                    f"{path}: unknown column(s): {', '.join(sorted(extra))}"
                )

            rows: list[dict[str, str]] = []
            for row in reader:
                if None in row:
                    raise ReportValidationError(
                        f"{path}:{reader.line_num}: row has more values than the header"
                    )
                rows.append(dict(row))
            return rows
    except OSError as exc:
        raise ReportValidationError(f"{path}: {exc}") from exc


def _group_by_mode(rows: Sequence[Mapping[str, Any]], path: Path) -> dict[str, list[dict]]:
    grouped: dict[str, list[dict]] = {}
    for index, row in enumerate(rows, start=2):
        mode = row.get("mode")
        if not isinstance(mode, str) or not mode:
            raise ReportValidationError(f"{path}:{index}: mode must be a non-empty string")
        grouped.setdefault(mode, []).append(dict(row))
    return grouped


def load_report_from_results(results_dir: str | Path) -> dict[str, Any]:
    """Build a canonical report from a ``strategy.run`` output directory.

    The Backtesting module writes ``effective_config.json``, ``summary.csv``,
    ``trade_fills.csv`` and ``daily_net_value.csv``. Only those files are read;
    the Backtesting source code is not imported or modified.
    """

    root = Path(results_dir)
    config_path = root / "effective_config.json"
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ReportValidationError(f"{config_path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ReportValidationError(f"{config_path}: invalid JSON: {exc}") from exc
    if not isinstance(config, dict):
        raise ReportValidationError(f"{config_path}: must contain a JSON object")

    summary_rows = _read_csv(root / "summary.csv", SUMMARY_FIELDS)
    fill_rows = _read_csv(root / "trade_fills.csv", TRADE_FILL_FIELDS)
    daily_rows = _read_csv(root / "daily_net_value.csv", DAILY_VALUE_FIELDS)

    if not summary_rows:
        raise ReportValidationError(f"{root / 'summary.csv'}: must contain at least one row")

    summary_by_mode: dict[str, dict] = {}
    for index, row in enumerate(summary_rows, start=2):
        mode = row.get("mode")
        if not isinstance(mode, str) or not mode:
            raise ReportValidationError(
                f"{root / 'summary.csv'}:{index}: mode must be a non-empty string"
            )
        if mode in summary_by_mode:
            raise ReportValidationError(
                f"{root / 'summary.csv'}:{index}: duplicate summary row for mode {mode!r}"
            )
        summary_by_mode[mode] = row

    fills_by_mode = _group_by_mode(fill_rows, root / "trade_fills.csv")
    daily_by_mode = _group_by_mode(daily_rows, root / "daily_net_value.csv")

    for mode in sorted(set(fills_by_mode) | set(daily_by_mode)):
        if mode not in summary_by_mode:
            raise ReportValidationError(
                f"{root}: mode {mode!r} appears in a detail file but not in summary.csv"
            )
    for mode in summary_by_mode:
        if mode not in daily_by_mode:
            raise ReportValidationError(
                f"{root / 'daily_net_value.csv'}: missing rows for mode {mode!r}"
            )

    strategies = {
        mode: {
            "summary": summary_by_mode[mode],
            "trade_fills": fills_by_mode.get(mode, []),
            "daily_net_value": daily_by_mode[mode],
        }
        for mode in sorted(summary_by_mode)
    }

    return canonicalize_report(
        {
            "schema_version": SCHEMA_VERSION,
            "config": config,
            "strategies": strategies,
        }
    )


def load_report_file(path: str | Path) -> dict[str, Any]:
    """Load and canonicalize a report JSON file."""

    report_path = Path(path)
    try:
        data = json.loads(report_path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ReportValidationError(f"{report_path}: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ReportValidationError(f"{report_path}: invalid JSON: {exc}") from exc
    return canonicalize_report(data)


def dump_report(report: Any) -> str:
    """Serialize a canonical report as stable, human-readable JSON."""

    canonical = canonicalize_report(report)
    return json.dumps(canonical, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def write_report(path: str | Path, report: Any) -> Path:
    """Write a canonical report to ``path``, creating parent directories."""

    report_path = Path(path)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(dump_report(report), encoding="utf-8")
    return report_path


def split_report(report: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    """Split a canonical report into its public and private halves.

    Public half (visible to a seeker, stored in the shared database):
      ``schema_version`` plus, per strategy, the ``summary`` and
      ``daily_net_value`` rows.

    Private half (kept secret, only committed to via its hash):
      the ``config`` (strategy parameters) plus, per strategy, the
      ``trade_fills`` rows.

    Each half serializes deterministically on its own, so a verifier can
    recompute the public hash from the shared public half alone.
    """

    canonical = canonicalize_report(report)
    public = {
        "schema_version": canonical["schema_version"],
        "strategies": {
            mode: {
                "summary": strategy["summary"],
                "daily_net_value": strategy["daily_net_value"],
            }
            for mode, strategy in canonical["strategies"].items()
        },
    }
    private = {
        "config": canonical["config"],
        "strategies": {
            mode: {"trade_fills": strategy["trade_fills"]}
            for mode, strategy in canonical["strategies"].items()
        },
    }
    return public, private


def canonicalize_public_report(public_report: Any) -> dict[str, Any]:
    """Validate and canonicalize a *public* report half.

    This is the structure a seeker receives from the shared marketplace
    database. It contains only ``schema_version`` plus, per strategy, the
    ``summary`` and ``daily_net_value`` rows — never ``config`` or
    ``trade_fills``. It canonicalizes deterministically so an independent
    verifier can reproduce the same public hash.
    """

    public = _require_mapping(public_report, "public_report")
    _check_keys(public, ("schema_version", "strategies"), "public_report")

    version = _text(public["schema_version"], "public_report.schema_version", max_length=16)
    if version != SCHEMA_VERSION:
        _fail(
            "public_report.schema_version",
            f"must be {SCHEMA_VERSION!r}, got {version!r}",
        )

    strategies = _require_mapping(public["strategies"], "public_report.strategies")
    if not strategies:
        _fail("public_report.strategies", "must not be empty")

    canonical_strategies: dict[str, Any] = {}
    for mode in sorted(strategies):
        if not isinstance(mode, str):
            _fail("public_report.strategies", "strategy keys must be strings")
        strategy = _require_mapping(
            strategies[mode], f"public_report.strategies[{mode!r}]"
        )
        _check_keys(
            strategy, PUBLIC_STRATEGY_FIELDS, f"public_report.strategies[{mode!r}]"
        )

        summary = _canonical_summary(
            strategy["summary"], f"public_report.strategies[{mode!r}].summary"
        )
        if summary["mode"] != mode:
            _fail(
                f"public_report.strategies[{mode!r}].summary.mode",
                f"must match strategy key {mode!r}",
            )

        daily = _require_sequence(
            strategy["daily_net_value"],
            f"public_report.strategies[{mode!r}].daily_net_value",
        )
        if not daily:
            _fail(
                f"public_report.strategies[{mode!r}].daily_net_value",
                "must contain at least one daily value",
            )
        canonical_daily = [
            _canonical_daily(
                row,
                f"public_report.strategies[{mode!r}].daily_net_value[{index}]",
                mode,
            )
            for index, row in enumerate(daily)
        ]

        canonical_strategies[mode] = {
            "summary": summary,
            "daily_net_value": canonical_daily,
        }

    return {
        "schema_version": version,
        "strategies": canonical_strategies,
    }
