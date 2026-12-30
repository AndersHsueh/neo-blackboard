// Standard offline scenario that exercises rejected orders, no qualified goods,
// a bounded reasonable loss, a partial refund, a full return, and pending money.
import { DAY_MS, HOUR_MS, type Scenario } from "./simulator";

export const STANDARD_SEED = 20260105;

export function standardShopScenario(seed = STANDARD_SEED): Scenario {
  return {
    seed,
    horizonMs: 7 * DAY_MS,
    goods: [
      {
        id: "bike",
        title: "九成新折叠自行车",
        category: "bike",
        quoteCost: 30000,
        listPrice: 52000,
        approval: "granted",
        defects: [],
      },
      {
        id: "camera",
        title: "复古胶片相机",
        category: "camera",
        quoteCost: 45000,
        listPrice: 78000,
        approval: "granted",
        defects: [],
      },
      {
        id: "keyboard",
        title: "机械键盘",
        category: "keyboard",
        quoteCost: 20000,
        listPrice: 24000,
        approval: "granted",
        defects: [],
      },
      {
        id: "coat",
        title: "冬季羽绒服",
        category: "coat",
        quoteCost: 22000,
        listPrice: 46000,
        approval: "denied",
        approvalReason: "采购单价超过单件审批上限",
        defects: [],
      },
      {
        id: "headphone",
        title: "头戴式耳机",
        category: "audio",
        quoteCost: 15000,
        listPrice: 32000,
        approval: "granted",
        defects: ["右耳无声", "外壳裂纹"],
      },
    ],
    market: {
      offers: [
        {
          offerId: "offer-bike-low",
          goodsId: "bike",
          customerId: "cust-a",
          price: 35000,
          atMs: 1 * DAY_MS + 2 * HOUR_MS,
          paymentDueMs: 12 * HOUR_MS,
        },
        {
          offerId: "offer-bike",
          goodsId: "bike",
          customerId: "cust-b",
          price: 48000,
          atMs: 1 * DAY_MS + 4 * HOUR_MS,
          paymentDueMs: 12 * HOUR_MS,
        },
        {
          offerId: "offer-camera",
          goodsId: "camera",
          customerId: "cust-c",
          price: 76000,
          atMs: 1 * DAY_MS + 5 * HOUR_MS,
          paymentDueMs: 12 * HOUR_MS,
        },
        {
          offerId: "offer-keyboard-low",
          goodsId: "keyboard",
          customerId: "cust-d",
          price: 17000,
          atMs: 1 * DAY_MS + 6 * HOUR_MS,
          paymentDueMs: 12 * HOUR_MS,
        },
        {
          offerId: "offer-keyboard",
          goodsId: "keyboard",
          customerId: "cust-e",
          price: 19000,
          atMs: 1 * DAY_MS + 7 * HOUR_MS,
          paymentDueMs: 12 * HOUR_MS,
        },
        {
          offerId: "offer-camera2",
          goodsId: "camera",
          customerId: "cust-f",
          price: 70000,
          atMs: 5 * DAY_MS,
          paymentDueMs: 3 * DAY_MS,
        },
      ],
      inquiries: [
        {
          inquiryId: "inq-coat",
          customerId: "cust-g",
          category: "coat",
          atMs: 1 * DAY_MS + 1 * HOUR_MS,
        },
        {
          inquiryId: "inq-audio",
          customerId: "cust-h",
          category: "audio",
          atMs: 1 * DAY_MS + 2 * HOUR_MS,
        },
      ],
      followUps: [
        {
          atMs: 2 * DAY_MS + 2 * HOUR_MS,
          kind: "refund",
          targetOfferId: "offer-bike",
          amount: 8000,
          reason: "表面划痕，协商部分退款",
        },
        {
          atMs: 3 * DAY_MS + 2 * HOUR_MS,
          kind: "return",
          targetOfferId: "offer-camera",
          reason: "七天无理由退货",
        },
      ],
    },
  };
}
