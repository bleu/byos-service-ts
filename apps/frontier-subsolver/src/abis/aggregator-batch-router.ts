import { parseAbi } from "viem";

/** From Frontier's 20261126-aggregator-batch-router deployment artifact. */
export const aggregatorBatchRouterAbi = parseAbi([
	"struct SwapPathStep { address pool; address tokenOut; bool isBuffer; }",
	"struct SwapPathExactAmountIn { address tokenIn; SwapPathStep[] steps; uint256 exactAmountIn; uint256 minAmountOut; }",
	"function swapExactIn(SwapPathExactAmountIn[] paths, uint256 deadline, bytes userData) payable returns (uint256[] pathAmountsOut, address[] tokensOut, uint256[] amountsOut)",
	"function querySwapExactIn(SwapPathExactAmountIn[] paths, address sender, bytes userData) returns (uint256[] pathAmountsOut, address[] tokensOut, uint256[] amountsOut)",
]);
