export const short = {
  en_US: "XBT (Bitcoin BLAKE2b) accumulation bot for NonKYC (and Neoxa)",
}

export const long = {
  en_US:
    "Buys XBT with BTC on NonKYC (XBT/BTC) or Neoxa Exchange, using one small post-only limit order at a time and a drawdown DCA or price tiers. " +
    "You deposit a capped BTC float and withdraw XBT yourself; the bot only places and cancels buy orders. " +
    "Boots disabled and in dry-run mode: it will not place real orders until you enable it and switch on live trading.",
}
