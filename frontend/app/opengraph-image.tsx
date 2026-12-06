import { ImageResponse } from "next/og"

/*
 * The card a shared link shows on LinkedIn, Slack and X. Generated from code
 * rather than checked in as an exported PNG, so the wording is reviewable and
 * cannot drift from what the product does. Every phrase on it is a capability
 * the code implements.
 */

export const alt = "CodeAtlas — every codebase has a map"
export const size = { width: 1200, height: 630 }
export const contentType = "image/png"

const BACKGROUND = "#08080a"
const FOREGROUND = "#f1f1f3"
const MUTED = "#a1a1aa"
const PRIMARY = "#9b6cf7" // --primary: hsl(258 90% 68%)

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "72px 80px",
          background: `radial-gradient(circle at 50% 0%, rgba(155,108,247,0.18), ${BACKGROUND} 60%)`,
          color: FOREGROUND,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <div
            style={{
              width: 56,
              height: 56,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 14,
              border: `2px solid ${PRIMARY}`,
              color: PRIMARY,
              fontSize: 34,
              fontWeight: 700,
            }}
          >
            /
          </div>
          <div style={{ fontSize: 36, fontWeight: 700, letterSpacing: -1 }}>CodeAtlas</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 88, fontWeight: 800, letterSpacing: -3, lineHeight: 1.02 }}>
            Every codebase
          </div>
          <div
            style={{ fontSize: 88, fontWeight: 800, letterSpacing: -3, lineHeight: 1.02, color: PRIMARY }}
          >
            has a map.
          </div>
          <div style={{ marginTop: 28, fontSize: 30, color: MUTED, maxWidth: 900 }}>
            Ask questions about any public GitHub repository and get answers that cite real files.
          </div>
        </div>

        <div style={{ display: "flex", gap: 14, fontSize: 22, color: MUTED }}>
          {["tree-sitter chunking", "hybrid retrieval + RRF", "grounded citations"].map((label) => (
            <div
              key={label}
              style={{
                display: "flex",
                padding: "8px 16px",
                borderRadius: 999,
                border: "1px solid rgba(255,255,255,0.18)",
              }}
            >
              {label}
            </div>
          ))}
        </div>
      </div>
    ),
    size
  )
}
