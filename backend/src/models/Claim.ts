import { InferSchemaType, Model, Schema, model, models } from "mongoose";

const claimSchema = new Schema(
  {
    claimText: {
      type: String,
      required: true,
      trim: true
    },
    description: {
      type: String,
      default: "",
      trim: true
    },
    category: {
      type: String,
      default: "Other",
      trim: true
    },
    tags: {
      type: [String],
      default: []
    },
    submitterWallet: {
      type: String,
      required: true,
      trim: true,
      index: true
    },
    solAmount: {
      type: Number,
      required: true,
      min: 0
    },
    createdAt: {
      type: Date,
      default: Date.now,
      immutable: true
    },
    bountyPDA: {
      type: String,
      required: true,
      trim: true,
      unique: true,
      index: true
    },
    // AI pre-screening result (filled in asynchronously after creation; optional)
    preScreen: {
      type: new Schema(
        {
          riskScore: { type: Number, min: 0, max: 100 },
          reason: String,
          isWorthFactChecking: Boolean
        },
        { _id: false }
      ),
      default: undefined
    }
  },
  {
    versionKey: false
  }
);

export type Claim = InferSchemaType<typeof claimSchema>;
export type ClaimModel = Model<Claim>;

export const ClaimModel = (models.Claim as ClaimModel) || model<Claim>("Claim", claimSchema);
