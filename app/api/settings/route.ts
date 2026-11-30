import { hash } from "bcryptjs";
import { NextResponse } from "next/server";
import { ApiError, jsonError, readJson, requireAdmin, requireUser } from "@/lib/api";
import { audit } from "@/lib/audit";
import { integrationStatus } from "@/lib/config";
import { prisma } from "@/lib/db";
import { BOUNCE_SENDER_KEY } from "@/lib/email/bounce-mail";
import { CATALOG_SOURCE_KEY, catalogAvailability } from "@/lib/youtube/catalog-source";
import { bounceSenderSchema, catalogSourceSchema, retentionSchema, userSchema } from "@/lib/schemas";

export async function GET() {
  try {
    const user = await requireUser();
    const settings = await prisma.appSetting.findMany();
    return NextResponse.json({
      integrations: integrationStatus(),
      settings: Object.fromEntries(settings.map((setting) => [setting.key, setting.value])),
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
    });
  } catch (error) {
    return jsonError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const user = await requireAdmin();
    const body = await readJson(request);
    const source = catalogSourceSchema.safeParse(body);
    if (source.success) {
      const available = catalogAvailability();
      if (source.data.catalogSource === "invidious" && !available.invidious) {
        throw new ApiError(400, "Invidious is not configured. Set INVIDIOUS_INSTANCE first.");
      }
      if (source.data.catalogSource === "youtube" && !available.youtube) {
        throw new ApiError(400, "The YouTube Data API key is not configured.");
      }
      await prisma.appSetting.upsert({
        where: { key: CATALOG_SOURCE_KEY },
        create: { key: CATALOG_SOURCE_KEY, value: source.data.catalogSource },
        update: { value: source.data.catalogSource },
      });
      await audit(user.id, "settings.catalogSource", "appSetting");
      return NextResponse.json({ saved: true, catalogSource: source.data.catalogSource });
    }
    if (body && typeof body === "object" && "bounceSenderEmail" in body) {
      const sender = bounceSenderSchema.parse(body);
      const value = sender.bounceSenderEmail.toLowerCase();
      await prisma.appSetting.upsert({
        where: { key: BOUNCE_SENDER_KEY },
        create: { key: BOUNCE_SENDER_KEY, value },
        update: { value },
      });
      await audit(user.id, "settings.bounceSender", "appSetting");
      return NextResponse.json({ saved: true, bounceSenderEmail: value });
    }
    const input = retentionSchema.parse(body);
    await prisma.$transaction([
      prisma.appSetting.upsert({
        where: { key: "exportRetentionDays" },
        create: { key: "exportRetentionDays", value: String(input.exportRetentionDays) },
        update: { value: String(input.exportRetentionDays) },
      }),
      prisma.appSetting.upsert({
        where: { key: "creatorRetentionDays" },
        create: { key: "creatorRetentionDays", value: String(input.creatorRetentionDays) },
        update: { value: String(input.creatorRetentionDays) },
      }),
    ]);
    await audit(user.id, "settings.retention", "appSetting");
    return NextResponse.json({ saved: true });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();
    const input = userSchema.parse(await readJson(request));
    const existing = await prisma.user.findUnique({ where: { email: input.email.toLowerCase() } });
    if (existing) throw new ApiError(409, "A user with that email already exists");
    const created = await prisma.user.create({
      data: {
        email: input.email.toLowerCase(),
        name: input.name,
        role: input.role,
        passwordHash: await hash(input.password, 12),
      },
      select: { id: true, email: true, name: true, role: true },
    });
    await audit(admin.id, "user.create", "user", created.id);
    return NextResponse.json({ user: created }, { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
