# XBT Accumulation Bot

Buys XBT (Bitcoin BLAKE2b) with BTC using small post-only limit orders, one at a time. It trades on **NonKYC** (pair XBT/BTC) or on Neoxa Exchange (pair BTCB2_BTC, which is closing).

## Setup on NonKYC

1. On NonKYC, create an API key with **Read** and **Trade** permission only. Do not enable withdrawals.
2. Open the dashboard, set "Exchange / pair" to NonKYC XBT/BTC and save.
3. Paste the NonKYC API key and secret into the key fields (the same fields hold the key of whichever exchange is selected).
4. Deposit a small BTC float on NonKYC by hand (the bot cannot deposit or withdraw).
5. Set the budget and a small order size. The NonKYC XBT book is thin (roughly $100 of asks within 5%), so keep each order to about $50 to $200 of BTC.
6. Tick "Bot enabled" and leave "Live trading" off first. The activity log shows each order it would place; check the bid sits one tick above the best bid. Turn Live trading on with a tiny budget and watch the first order.

## Strategy

The default is the drawdown DCA: each interval the bot may buy more chunks the further the best ask is below its moving average, and each band can only spend its share of the budget. Orders are resting post-only bids. The bot re-reads the order book before sending and refuses any buy that would cross the best ask.

## Switching exchanges

Stop the bot and cancel any open order first. The bot will not switch while an order is open.

## Notes

The bot only places and cancels buy orders. You withdraw XBT yourself on the exchange's website. The NonKYC order calls were written from its documented API and have not been tested with a live key, so start tiny. Experimental software; never risk more than you can afford to lose.
