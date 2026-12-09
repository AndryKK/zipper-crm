import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { supabaseServer } from "@/lib/supabase";
import { auth } from "@/lib/auth";
import { uploadToR2 } from "@/lib/r2";

export const runtime = "nodejs";

// Unlike product photos (app/api/products/[id]/{main-image,photos}/route.ts),
// which get cropped to a 300x300 WebP thumbnail client-side before upload
// (components/admin/image-crop-modal.tsx), category images had no resizing
// step at all — whatever file an admin picked went to R2 at native
// resolution. The storefront renders them at 4:3, at most a few hundred CSS
// pixels wide (CategoryCard.tsx, SubcategoriesGrid.tsx), on its two
// highest-traffic pages (home, every catalog page) — this was almost
// certainly the single biggest page-weight contributor on that storefront
// (confirmed: its next.config.ts disables Next's own image optimization to
// save Vercel usage, so whatever ships here is exactly what every visitor
// downloads, unresized). Fixed at the upload boundary instead of asking
// the storefront to compensate for an oversized source it can't control.
const MAX_WIDTH = 1000;
const MAX_HEIGHT = 750;
const WEBP_QUALITY = 82;

const ALLOWED_FIELDS = ["img", "image_new_shop"] as const;
type AllowedField = (typeof ALLOWED_FIELDS)[number];

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const fieldParam = req.nextUrl.searchParams.get("field") ?? "img";
    if (!(ALLOWED_FIELDS as readonly string[]).includes(fieldParam)) {
      return NextResponse.json({ error: "Invalid field" }, { status: 400 });
    }
    const field = fieldParam as AllowedField;

    const formData = await req.formData();
    const file = formData.get("img") as File | null;
    if (!file) return NextResponse.json({ error: "No file" }, { status: 400 });

    const filename = `${Date.now()}-${Math.random().toString(36).slice(2)}.webp`;
    const key = `categories/${filename}`;

    const bytes = await file.arrayBuffer();
    // fit: "inside" scales down to fit within the box without cropping or
    // upscaling (withoutEnlargement) — a photo already smaller than this
    // passes through near-untouched aside from the WebP re-encode.
    const resized = await sharp(Buffer.from(bytes))
      .resize(MAX_WIDTH, MAX_HEIGHT, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
    const resizedArrayBuffer = resized.buffer.slice(resized.byteOffset, resized.byteOffset + resized.byteLength) as ArrayBuffer;
    const publicUrl = await uploadToR2(key, resizedArrayBuffer, "image/webp");

    const { data: updated, error: dbError } = await supabaseServer
      .from("categories")
      .update({ [field]: publicUrl })
      .eq("id", parseInt(id))
      .select(field)
      .single();

    if (dbError) return NextResponse.json({ error: dbError.message }, { status: 500 });

    return NextResponse.json({ [field]: (updated as Record<string, unknown> | null)?.[field] });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[category image upload]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
