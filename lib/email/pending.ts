import type { Prisma } from "@prisma/client";

/** Emails waiting for Instantly / a verification provider. Leave once verifiedAt is set. */
export const pendingVerificationWhere: Prisma.EmailContactWhereInput = {
  verifiedAt: null,
  emailAddress: { not: "" },
  verificationStatus: { notIn: ["VERIFIED", "INVALID", "NOT_FOUND"] },
  creator: { hidden: false },
};
