# XBT Accumulation Bot

Standalone StartOS service that accumulates XBT (Bitcoin BLAKE2b) with BTC on NonKYC (XBT/BTC) or Neoxa Exchange (closing).

- Buy rule: drawdown DCA against a moving average (or up to three fixed price tiers).
- Execution: one post-only (maker) limit order at a time; the next is placed only after the previous one fills. On NonKYC the bot re-reads the book and refuses any bid that would cross the best ask.
- Funds: you deposit BTC and withdraw XBT yourself (neither exchange API is used for that).
- Safe by default: disabled, dry-run mode, zero budget.
