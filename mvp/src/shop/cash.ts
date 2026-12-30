/**
 * 计算采购可用现金（单位：分）。模拟账本和以后的真实账本都应使用这条规则。
 *
 *   可用现金 = 当前现金 − 已批准但尚未支付的退款之和
 *
 * 每笔退款从批准（refund.pending）起就预留资金，包括因等待收款而延后的退款。
 * 客户刚提出、尚未批准的退款，以及已拒绝的退款，不预留资金。
 * 退款实际支付后，现金已经减少，该退款不再计入预留，因此不会重复扣除。
 * 采购金额小于或等于可用现金时可以批准，超过时必须拒绝。
 *
 * 如果退款在对应订单收款前就已批准，预留金额可能大于当前现金，结果为负数；
 * 此时不能采购，等订单收款后再恢复可用额度。
 */
export function availableCashForPurchase(
  cashCents: number,
  approvedUnpaidRefundsCents: Iterable<number>,
): number {
  let reserved = 0;
  for (const amount of approvedUnpaidRefundsCents) reserved += amount;
  return cashCents - reserved;
}
