export const tokenEstimator = 'utf8-bytes-divided-by-4-v1'

export const estimateTextTokens = (value) =>
  Math.ceil(Buffer.byteLength(value, 'utf8') / 4)

export const jsonWithTokenEstimate = (value, spacing) => {
  const usageEstimate = {
    estimator: tokenEstimator,
    estimatedResponseTokens: 0,
    exact: false,
  }
  const enriched = { ...value, usageEstimate }
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const serialized = JSON.stringify(enriched, null, spacing)
    const estimate = estimateTextTokens(serialized)
    if (estimate === usageEstimate.estimatedResponseTokens) break
    usageEstimate.estimatedResponseTokens = estimate
  }
  return JSON.stringify(enriched, null, spacing)
}
