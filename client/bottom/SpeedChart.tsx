import { useState } from "react";
import { Text, View } from "react-native";
import type { CallSample } from "../../shared/contracts";
import { font, radius, space, tabular, tint, type Colors } from "../theme";
import { buildDualChartLayout } from "./chartGeometry";

const PLOT_HEIGHT = 84;

export function SpeedChart({
  colors,
  samples,
  title,
  summary,
  speedLegend,
  cacheLegend,
}: {
  colors: Colors;
  samples: readonly CallSample[];
  title: string;
  summary: string | null;
  speedLegend: string;
  cacheLegend: string;
}) {
  const [plotWidth, setPlotWidth] = useState(0);
  const layout = buildDualChartLayout(samples, plotWidth, PLOT_HEIGHT);
  const lastSpeed = layout.speedPoints[layout.speedPoints.length - 1] ?? null;
  const lastCache = layout.cachePoints[layout.cachePoints.length - 1] ?? null;

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: radius.lg,
        paddingHorizontal: 10,
        paddingTop: 10,
        paddingBottom: 8,
        backgroundColor: tint(colors.foreground, 0.025),
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <Text style={{ ...font.overline, color: colors.foregroundMuted, flexShrink: 0 }}>{title}</Text>
        {summary ? (
          <Text
            style={{
              ...font.caption,
              ...tabular,
              color: colors.foregroundMuted,
              flexShrink: 1,
              textAlign: "right",
            }}
          >
            {summary}
          </Text>
        ) : null}
      </View>

      <View
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.width);
          if (next > 0 && next !== plotWidth) setPlotWidth(next);
        }}
        style={{ height: PLOT_HEIGHT, position: "relative", overflow: "hidden" }}
      >
        {layout.gridYs.map((y, index) => (
          <View
            key={index}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: y,
              height: 1,
              backgroundColor: tint(colors.foreground, 0.08),
            }}
          />
        ))}

        {layout.cacheSegments.map((seg, index) => (
          <View
            key={`c-${index}`}
            style={{
              position: "absolute",
              left: seg.left,
              top: seg.top,
              width: seg.length,
              height: 2,
              borderRadius: 1,
              backgroundColor: colors.foregroundMuted,
              opacity: 0.75,
              transform: [{ rotate: `${seg.angleDeg}deg` }],
            }}
          />
        ))}

        {layout.speedSegments.map((seg, index) => (
          <View
            key={`s-${index}`}
            style={{
              position: "absolute",
              left: seg.left,
              top: seg.top,
              width: seg.length,
              height: 2,
              borderRadius: 1,
              backgroundColor: colors.accent,
              transform: [{ rotate: `${seg.angleDeg}deg` }],
            }}
          />
        ))}

        {lastCache ? (
          <View
            style={{
              position: "absolute",
              left: lastCache.x - 3,
              top: lastCache.y - 3,
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: colors.surface0,
              borderWidth: 1.5,
              borderColor: colors.foregroundMuted,
            }}
          />
        ) : null}

        {lastSpeed ? (
          <>
            <View
              style={{
                position: "absolute",
                left: lastSpeed.x - 6,
                top: lastSpeed.y - 6,
                width: 12,
                height: 12,
                borderRadius: 6,
                backgroundColor: tint(colors.accent, 0.2),
              }}
            />
            <View
              style={{
                position: "absolute",
                left: lastSpeed.x - 3.5,
                top: lastSpeed.y - 3.5,
                width: 7,
                height: 7,
                borderRadius: 3.5,
                backgroundColor: colors.accent,
              }}
            />
          </>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 12, height: 3, borderRadius: 1.5, backgroundColor: colors.accent }} />
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{speedLegend}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 12, height: 3, borderRadius: 1.5, backgroundColor: colors.foregroundMuted }} />
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>{cacheLegend}</Text>
        </View>
      </View>
    </View>
  );
}
