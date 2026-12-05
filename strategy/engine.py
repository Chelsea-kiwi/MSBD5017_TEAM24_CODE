"""Run independent cash-funded asset accounts and aggregate their results."""

from collections import deque
from dataclasses import dataclass
from datetime import date, datetime, timedelta
import math
from statistics import median, stdev

import backtrader as bt


SYMBOLS = ("BTCUSDT", "ETHUSDT")
ROLLING_VOL_MODE = "rolling_volatility_60_90_v1"
ROLLING_VOL_SLEEVE = "rolling_volatility_switch_v1"
LEGACY_MODES = ("buy_hold", "ma", "mixed", "momentum", ROLLING_VOL_MODE)
RSI_MODE = "rsi14_mean_reversion_v1"
RSI_WARMUP_DAYS = 30
MODE_SLEEVES = {
    "ma": ("ma",),
    "momentum": ("momentum",),
    "mixed": ("ma", "momentum"),
    "buy_hold": ("buy_hold",),
    ROLLING_VOL_MODE: (ROLLING_VOL_SLEEVE,),
    RSI_MODE: (RSI_MODE,),
}


class WilderRSI14:
    """Initialize on 14 daily changes, then apply Wilder smoothing."""

    period = 14

    def __init__(self):
        self.previous_close = None
        self.changes = 0
        self.average_gain = 0.0
        self.average_loss = 0.0

    def update(self, close):
        previous_close = self.previous_close
        self.previous_close = close
        if previous_close is None:
            return None

        change = close - previous_close
        gain = max(change, 0)
        loss = max(-change, 0)
        if self.changes < self.period:
            self.changes += 1
            self.average_gain += gain
            self.average_loss += loss
            if self.changes < self.period:
                return None
            self.average_gain /= self.period
            self.average_loss /= self.period
        else:
            self.average_gain = (self.average_gain * (self.period - 1) + gain) / self.period
            self.average_loss = (self.average_loss * (self.period - 1) + loss) / self.period

        if self.average_loss == 0:
            # The local strategy treats a flat series as neutral.
            return 100.0 if self.average_gain > 0 else 50.0
        return 100 - 100 / (1 + self.average_gain / self.average_loss)


def rsi_state(previous_state, value):
    # Adapted from QuantConnect LEAN RsiAlphaModel (Apache 2.0).
    # https://github.com/QuantConnect/Lean/blob/84b991b577365d35229990e28cf165690e453598/Algorithm.Framework/Alphas/RsiAlphaModel.py
    if value < 30:
        return "low"
    if value > 70:
        return "high"
    if (previous_state == "low" and value > 35) or (previous_state == "high" and value < 65):
        return None
    return previous_state


@dataclass(frozen=True)
class Bar:
    day: date
    open: float
    close: float


@dataclass(frozen=True)
class Fill:
    sleeve: str
    symbol: str
    signal_date: date | None
    fill_date: date
    side: str
    quantity: float
    open_price: float
    fill_price: float
    notional_usdt: float
    commission_usdt: float


@dataclass(frozen=True)
class DailyValue:
    date: date
    cash_usdt: float
    market_value_usdt: float
    equity_usdt: float


class DailyOpenClose(bt.feed.DataBase):
    """Use the real open and close and leave unavailable lines unset."""

    def start(self):
        super().start()
        self.bars = iter(self.p.dataname)

    def _load(self):
        bar = next(self.bars, None)
        if bar is None:
            return False
        self.lines.datetime[0] = bt.date2num(datetime.combine(bar.day, datetime.min.time()))
        self.lines.open[0] = bar.open
        self.lines.close[0] = bar.close
        # BackBroker's open-fill routine expects high and low bounds.
        # These placeholders equal the open. With slip_out=True, the broker
        # uses the configured slippage even when it exceeds these bounds.
        self.lines.high[0] = bar.open
        self.lines.low[0] = bar.open
        return True


class AssetStrategy(bt.Strategy):
    params = (("sleeve", None), ("config", None))

    def __init__(self):
        self.config = self.p.config
        window = max(self.config["ma_long"], self.config["momentum_days"] + 1)
        self.closes = deque(maxlen=window)
        self.target = None
        self.signal_date = None
        self.fills = []
        self.daily_values = []
        if self.p.sleeve == ROLLING_VOL_SLEEVE:
            self.vol_closes = deque(maxlen=self.config["rolling_volatility_return_days"])
            self.past_volatility = deque(maxlen=self.config["rolling_volatility_median_days"])
        if self.p.sleeve == RSI_MODE:
            self.rsi = WilderRSI14()
            self.rsi_state = None
            self.target = False
            self.last_warmup_day = self.config["start_date"] - timedelta(days=1)

    def next(self):
        day = self.data.datetime.date()
        close = self.data.close[0]
        self.closes.append(close)

        if day >= self.config["start_date"]:
            cash = self.broker.getcash()
            market_value = self.position.size * close
            self.daily_values.append(DailyValue(day, cash, market_value, cash + market_value))

        signal_rule = self.p.sleeve
        if signal_rule == RSI_MODE:
            self.update_rsi_target(day, close)
            return
        if signal_rule == ROLLING_VOL_SLEEVE:
            vol_days = self.config["rolling_volatility_return_days"]
            med_days = self.config["rolling_volatility_median_days"]
            if len(self.vol_closes) < vol_days:
                self.vol_closes.append(close)
                return
            window = [*self.vol_closes, close]
            daily_returns = [b / a - 1 for a, b in zip(window, window[1:])]
            volatility = stdev(daily_returns)
            threshold = median(self.past_volatility) if len(self.past_volatility) == med_days else None
            self.vol_closes.append(close)
            self.past_volatility.append(volatility)
            if threshold is None:
                return
            signal_rule = "ma" if volatility >= threshold else "momentum"

        if signal_rule == "ma":
            short_window = self.config["ma_short"]
            long_window = self.config["ma_long"]
            if len(self.closes) >= long_window:
                closes = list(self.closes)
                short_average = math.fsum(closes[-short_window:]) / short_window
                long_average = math.fsum(closes[-long_window:]) / long_window
                self.target = short_average > long_average
                self.signal_date = day
        elif signal_rule == "momentum":
            lookback = self.config["momentum_days"]
            if len(self.closes) > lookback:
                # A positive return is equivalent to this comparison because prices are positive.
                self.target = close > self.closes[-lookback - 1]
                self.signal_date = day

    def update_rsi_target(self, day, close):
        value = self.rsi.update(close)
        if value is None:
            return
        state = rsi_state(self.rsi_state, value)
        # Carry indicator and signal state through warmup. Only its final
        # close can set a target for the first scoring open.
        if state is not None and state != self.rsi_state and day >= self.last_warmup_day:
            self.target = state == "low"
            self.signal_date = day
        self.rsi_state = state

    def prenext_open(self):
        # Buy-and-hold can run from a dataset that starts on the test date.
        # Backtrader dispatches the first opening event through this hook.
        self.next_open()

    def next_open(self):
        day = self.data.datetime.date()
        if day < self.config["start_date"]:
            return

        # The target was fixed at the previous close. The benchmark instead
        # has a standing instruction to invest from the first test open.
        target = True if self.p.sleeve == "buy_hold" else self.target
        if target is None:
            raise RuntimeError(f"{self.data._name} has insufficient signal history for {day}")
        if target == bool(self.position.size):
            return

        opening_price = self.data.open[0]
        order_info = {"signal_date": self.signal_date, "open_price": opening_price}
        if target:
            cash = self.broker.getcash()
            buy_price = opening_price * (1 + self.config["slippage_rate"])
            cost_per_unit = buy_price * (1 + self.config["commission_rate"])
            # Keep a few units of floating-point precision in cash so the
            # broker's independent cost calculation cannot reject the buy.
            size = (cash - 8 * math.ulp(cash)) / cost_per_unit
            self.buy(size=size, **order_info)
        else:
            self.close(**order_info)

    def notify_order(self, order):
        if order.status in (order.Submitted, order.Accepted):
            return
        if order.status != order.Completed:
            raise RuntimeError(f"{self.data._name} {self.p.sleeve} order {order.getstatusname()}")

        quantity = abs(order.executed.size)
        self.fills.append(Fill(
            sleeve=self.p.sleeve,
            symbol=self.data._name,
            signal_date=order.info.signal_date,
            fill_date=bt.num2date(order.executed.dt).date(),
            side="BUY" if order.isbuy() else "SELL",
            quantity=quantity,
            open_price=order.info.open_price,
            fill_price=order.executed.price,
            notional_usdt=quantity * order.executed.price,
            commission_usdt=order.executed.comm,
        ))


def run_portfolio(mode, market, config):
    sleeves = MODE_SLEEVES[mode]
    account_cash = config["initial_cash"] / (len(sleeves) * len(SYMBOLS))
    accounts = []
    for sleeve in sleeves:
        for symbol in SYMBOLS:
            # An independent broker per sleeve/asset prevents cash transfers
            # between assets or strategies as their returns diverge.
            engine = bt.Cerebro(cheat_on_open=True, stdstats=False)
            engine.broker.setcash(account_cash)
            engine.broker.setcommission(
                commission=config["commission_rate"], percabs=True, stocklike=True,
            )
            engine.broker.set_slippage_perc(
                config["slippage_rate"], slip_open=True, slip_match=True, slip_out=True,
            )
            engine.adddata(DailyOpenClose(dataname=market[symbol]), name=symbol)
            engine.addstrategy(AssetStrategy, sleeve=sleeve, config=config)
            accounts.append(engine.run(runonce=False, preload=False)[0])

    daily_values = []
    for values in zip(*(account.daily_values for account in accounts), strict=True):
        day = values[0].date
        if any(value.date != day for value in values):
            raise RuntimeError("Asset account dates are out of sync")
        cash = math.fsum(value.cash_usdt for value in values)
        market_value = math.fsum(value.market_value_usdt for value in values)
        daily_values.append(DailyValue(day, cash, market_value, cash + market_value))

    fills = sorted(
        (fill for account in accounts for fill in account.fills),
        key=lambda fill: (fill.fill_date, fill.sleeve, fill.symbol),
    )
    return daily_values, fills
