import { Types } from "mongoose";
import { OrderModel } from "./order.model";

interface DuplicateIdempotencyKey {
  readonly _id: { readonly buyerEmail: string; readonly idempotencyKey: string };
  readonly count: number;
}

interface InvalidIdempotencyRecord {
  readonly _id: Types.ObjectId;
}

export interface OrderIdempotencyPreflight {
  readonly duplicateKeys: readonly DuplicateIdempotencyKey[];
  readonly invalidRecords: readonly InvalidIdempotencyRecord[];
}

export async function inspectOrderIdempotency(): Promise<OrderIdempotencyPreflight> {
  const [duplicateKeys, invalidRecords] = await Promise.all([
    OrderModel.aggregate<DuplicateIdempotencyKey>([
      { $match: { idempotencyKey: { $type: "string", $gt: "" } } },
      {
        $group: {
          _id: { buyerEmail: "$buyerEmail", idempotencyKey: "$idempotencyKey" },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 100 },
    ]).exec(),
    OrderModel.find({
      $or: [
        {
          idempotencyKey: {
            $type: "string",
            $gt: "",
            $not: /^[a-f\d]{64}$/,
          },
        },
        {
          idempotencyKey: { $type: "string", $gt: "" },
          idempotencyRequestHash: { $not: /^[a-f\d]{64}$/ },
        },
      ],
    })
      .select("_id")
      .limit(100)
      .lean<InvalidIdempotencyRecord[]>()
      .exec(),
  ]);
  return { duplicateKeys, invalidRecords };
}

export function hasOrderIdempotencyBlockers(preflight: OrderIdempotencyPreflight): boolean {
  return preflight.duplicateKeys.length > 0 || preflight.invalidRecords.length > 0;
}
