import { NextResponse, type NextRequest } from "next/server";

/** 308-redirect the retired /changelog URL (and any subpath) to /updates. */
export function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug?: string[] }> },
) {
  return params.then(({ slug }) =>
    NextResponse.redirect(
      new URL(`/updates${slug?.length ? "/" + slug.join("/") : ""}`, request.url),
      308,
    ),
  );
}
