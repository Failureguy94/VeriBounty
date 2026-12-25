import { InferSchemaType, Model, Schema, model, models } from "mongoose";

/** The AI auditor's opinion on one bounty. `decision` is unset until it succeeds. */
const auditSchema = new Schema(
  {
    bountyPDA: { type: String, required: true, unique: true, index: true },
    decision: { type: String, enum: ["confirm", "escalate"] },
    claimIsTrue: { type: Boolean, default: null },
    confidence: { type: Number, min: 0, max: 1 },
    reasoning: String,
    sources: { type: [new Schema({ title: String, url: String }, { _id: false })], default: [] },
    txSignature: String,
    attempts: { type: Number, default: 0 },
    lastAttemptAt: Date
  },
  { versionKey: false, timestamps: true }
);

export type Audit = InferSchemaType<typeof auditSchema>;
export const AuditModel = (models.Audit as Model<Audit>) || model<Audit>("Audit", auditSchema);
