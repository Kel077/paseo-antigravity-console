import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { ConsoleVisualTheme } from "./consoleThemes";
import { upper } from "./format";
import { font, radius, space, tabular, tint, toneColor, type Colors, type Tone } from "./theme";

type PressState = { pressed: boolean; hovered?: boolean };

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export function Button({
  colors,
  label,
  icon,
  onPress,
  variant = "secondary",
  size = "md",
  loading = false,
  disabled = false,
  accessibilityLabel,
}: {
  colors: Colors;
  label: string;
  icon?: string;
  onPress(): void;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  loading?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const inactive = disabled || loading;
  const foreground =
    variant === "primary" ? colors.accentForeground : variant === "danger" ? colors.statusDanger : colors.foreground;
  const background = (state: PressState) => {
    const active = !inactive && (state.pressed || state.hovered);
    switch (variant) {
      case "primary":
        return colors.accent;
      case "danger":
        return tint(colors.statusDanger, active ? 0.2 : 0.1);
      case "ghost":
        return active ? tint(colors.foreground, 0.07) : "transparent";
      default:
        return active ? tint(colors.foreground, 0.06) : colors.surface1;
    }
  };
  const height = size === "sm" ? 30 : 36;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy: loading }}
      disabled={inactive}
      onPress={onPress}
      style={(state) => ({
        height,
        paddingHorizontal: label ? (size === "sm" ? space.md : space.lg) : 0,
        width: label ? undefined : height,
        borderRadius: radius.md,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: space.sm - 2,
        backgroundColor: background(state as PressState),
        borderWidth: variant === "secondary" ? 1 : 0,
        borderColor: colors.border,
        opacity: disabled ? 0.45 : variant === "primary" && (state as PressState).pressed ? 0.85 : 1,
      })}
    >
      {loading ? (
        <ActivityIndicator size="small" color={foreground} />
      ) : icon ? (
        <Icon name={icon} size={size === "sm" ? 14 : 16} color={foreground} />
      ) : null}
      {label ? (
        <Text numberOfLines={1} style={{ ...(size === "sm" ? font.small : font.body), color: foreground, fontWeight: "500" }}>
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function IconButton({
  colors,
  icon,
  label,
  onPress,
  active = false,
  loading = false,
  disabled = false,
  tone = "neutral",
}: {
  colors: Colors;
  icon: string;
  label: string;
  onPress(): void;
  active?: boolean;
  loading?: boolean;
  disabled?: boolean;
  tone?: Tone;
}) {
  const color = tone === "neutral" ? colors.foregroundMuted : toneColor(colors, tone);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled || loading, busy: loading, expanded: active }}
      disabled={disabled || loading}
      onPress={onPress}
      style={(state) => ({
        width: 32,
        height: 32,
        borderRadius: radius.md,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.4 : 1,
        backgroundColor:
          active || (state as PressState).pressed || (state as PressState).hovered
            ? tint(colors.foreground, 0.07)
            : "transparent",
      })}
    >
      {loading ? <ActivityIndicator size="small" color={color} /> : <Icon name={icon} size={16} color={color} />}
    </Pressable>
  );
}

export function Badge({
  colors,
  label,
  tone = "neutral",
  dot = false,
  icon,
  maxWidth,
}: {
  colors: Colors;
  label: string;
  tone?: Tone;
  dot?: boolean;
  icon?: string;
  maxWidth?: number;
}) {
  const color = toneColor(colors, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: space.sm,
        height: 22,
        maxWidth,
        borderRadius: radius.pill,
        backgroundColor: tone === "neutral" ? tint(colors.foreground, 0.06) : tint(color, 0.13),
      }}
    >
      {dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} /> : null}
      {icon ? <Icon name={icon} size={12} color={tone === "neutral" ? colors.foregroundMuted : color} /> : null}
      <Text
        numberOfLines={1}
        style={{
          ...font.caption,
          fontWeight: "500",
          color: tone === "neutral" ? colors.foregroundMuted : color,
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

/** First visible character of a label (handles CJK and emoji). */
function initial(label: string): string {
  const first = Array.from(label.trim())[0] ?? "?";
  return upper(first);
}

/** A stable, readable hue per account so accounts are easy to tell apart. */
export function hueFor(seed: string): number {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  // Skip the reds (status colors) and keep hues that read well on light and dark surfaces.
  const palette = [212, 262, 190, 152, 32, 330, 236, 172];
  return palette[hash % palette.length]!;
}

export function Avatar({
  colors,
  label,
  logo,
  logoFrame = "full",
  hue,
  size = 40,
}: {
  colors: Colors;
  label: string;
  /** Inline SVG drawn in the avatar tile instead of an initial. */
  logo?: string;
  /** "full" fills the squircle edge-to-edge; "tile" frames a mark inside a bordered tile. */
  logoFrame?: "full" | "tile";
  hue?: number;
  size?: number;
}) {
  if (logo) {
    if (logoFrame === "tile") {
      return (
        <View
          style={{
            width: size,
            height: size,
            borderRadius: Math.round(size * 0.3),
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Icon icon={{ svg: logo }} size={Math.round(size * 0.6)} color={colors.foreground} />
        </View>
      );
    }
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.22),
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        }}
      >
        <Icon icon={{ svg: logo }} size={size} color={colors.foreground} />
      </View>
    );
  }
  const ink = hue === undefined || hue < 180 ? colors.accent : colors.foreground;
  const wash = tint(ink, 0.16);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: wash,
      }}
    >
      <Text style={{ fontSize: Math.round(size * 0.42), fontWeight: "600", color: ink }}>{initial(label)}</Text>
    </View>
  );
}

export function Bar({
  colors,
  fraction,
  tone,
  height = 6,
  marker,
}: {
  colors: Colors;
  fraction: number;
  tone: Tone;
  height?: number;
  /** 0..1 vertical reference line, drawn slightly taller than the bar. */
  marker?: number;
}) {
  const width = `${Math.max(0, Math.min(1, fraction)) * 100}%` as const;
  const fill = toneColor(colors, tone);
  // The track is a light step of the fill's own color, so the state reads across the whole bar.
  const track = tone === "neutral" ? tint(colors.foreground, 0.08) : tint(fill, 0.16);
  const bar = (
    <View style={{ height, borderRadius: height / 2, backgroundColor: track, overflow: "hidden" }}>
      <View style={{ height, width, borderRadius: height / 2, backgroundColor: fill }} />
    </View>
  );
  if (marker === undefined) return bar;
  const left = `${Math.max(0, Math.min(1, marker)) * 100}%` as const;
  return (
    <View style={{ height }}>
      {bar}
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          left,
          top: -2,
          bottom: -2,
          width: 2,
          marginLeft: -1,
          borderRadius: 1,
          backgroundColor: colors.foreground,
          opacity: 0.55,
        }}
      />
    </View>
  );
}

export function Callout({
  colors,
  tone,
  icon,
  title,
  children,
  action,
}: {
  colors: Colors;
  tone: Tone;
  icon: string;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const color = toneColor(colors, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        gap: space.md,
        padding: space.md,
        borderRadius: radius.md,
        backgroundColor: tint(color, tone === "neutral" ? 0.07 : 0.1),
        alignItems: "flex-start",
      }}
    >
      <View style={{ paddingTop: 1 }}>
        <Icon name={icon} size={16} color={color} />
      </View>
      <View style={{ flex: 1, gap: space.xs }}>
        <Text style={{ ...font.small, fontWeight: "600", color: colors.foreground }}>{title}</Text>
        {children}
        {action ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginTop: space.xs }}>{action}</View> : null}
      </View>
    </View>
  );
}

export function Card({
  colors,
  children,
  style,
  elevated = false,
}: {
  colors: Colors;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  elevated?: boolean;
}) {
  return (
    <View
      style={[
        {
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: radius.lg,
          backgroundColor: colors.surface1,
        },
        elevated
          ? {
              shadowColor: colors.foreground,
              shadowOpacity: 0.12,
              shadowRadius: 18,
              shadowOffset: { width: 0, height: 8 },
              elevation: 6,
            }
          : null,
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function Divider({ colors }: { colors: Colors }) {
  return <View style={{ height: 1, backgroundColor: colors.border }} />;
}

export function Muted({ colors, children, small = false }: { colors: Colors; children: ReactNode; small?: boolean }) {
  return <Text style={{ ...(small ? font.caption : font.small), color: colors.foregroundMuted }}>{children}</Text>;
}


// ---------------------------------------------------------------------------------------------
// Console canvas primitives. Everything below paints with a ConsoleVisualTheme: flat surfaces,
// hairline borders, one accent; light themes add a faint physical shadow under cards.

/** The theme's card shadow, or nothing on dark themes. */
export function consoleShadow(visual: ConsoleVisualTheme): ViewStyle | null {
  const shadow = visual.cardShadow;
  return shadow
    ? { shadowColor: shadow.color, shadowOpacity: shadow.opacity, shadowRadius: shadow.radius, shadowOffset: { width: 0, height: shadow.offsetY } }
    : null;
}

/** A console panel: raised surface, 1px hairline, 12px corners. */
export function ConsoleCard({
  visual,
  children,
  style,
}: {
  visual: ConsoleVisualTheme;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors } = visual;
  return (
    <View
      style={[
        {
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: radius.lg,
          backgroundColor: colors.surface1,
          ...consoleShadow(visual),
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** A plain rounded meter; the tone carries severity (accent, warning, danger) over a faint neutral track. */
export function ConsoleBar({
  visual,
  fraction,
  tone,
  height = 6,
  marker,
}: {
  visual: ConsoleVisualTheme;
  fraction: number;
  tone: Tone;
  height?: number;
  /** 0..1 vertical reference line, drawn slightly taller than the bar. */
  marker?: number;
}) {
  const { colors } = visual;
  const width = `${Math.max(0, Math.min(1, fraction)) * 100}%` as const;
  const bar = (
    <View style={{ height, borderRadius: height / 2, backgroundColor: tint(colors.foreground, 0.08), overflow: "hidden" }}>
      <View style={{ height, width, borderRadius: height / 2, backgroundColor: toneColor(colors, tone) }} />
    </View>
  );
  if (marker === undefined) return bar;
  const left = `${Math.max(0, Math.min(1, marker)) * 100}%` as const;
  return (
    <View style={{ height }}>
      {bar}
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          left,
          top: -2,
          bottom: -2,
          width: 2,
          marginLeft: -1,
          borderRadius: 1,
          backgroundColor: colors.foreground,
          opacity: 0.55,
        }}
      />
    </View>
  );
}

/** Section heading: the title, an optional muted count, and an optional control on the right. */
export function ConsoleSectionHeader({
  visual,
  title,
  count,
  right,
}: {
  visual: ConsoleVisualTheme;
  title: string;
  count?: number;
  right?: ReactNode;
}) {
  const { colors } = visual;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.md, rowGap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexGrow: 1, flexShrink: 1 }}>
        <Text accessibilityRole="header" numberOfLines={1} style={{ ...font.heading, color: colors.foreground, flexShrink: 1 }}>
          {title}
        </Text>
        {count !== undefined ? (
          <View
            style={{
              minWidth: 20,
              height: 20,
              paddingHorizontal: 6,
              borderRadius: radius.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: tint(colors.foreground, 0.07),
            }}
          >
            <Text style={{ ...font.caption, ...tabular, fontWeight: "500", color: colors.foregroundMuted }}>{count}</Text>
          </View>
        ) : null}
      </View>
      {right}
    </View>
  );
}

/** The console's own settings panel; the host's settings card follows Paseo's theme, not the console's. */
export function ConsoleSettingsCard({ visual, children }: { visual: ConsoleVisualTheme; children: ReactNode }) {
  return <ConsoleCard visual={visual}>{children}</ConsoleCard>;
}

export function ConsoleSettingsRow({
  visual,
  label,
  hint,
  first = false,
  disabled = false,
  children,
}: {
  visual: ConsoleVisualTheme;
  label: string;
  hint?: string;
  /** The first row draws no separator above it. */
  first?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const { colors } = visual;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: space.lg,
        rowGap: space.sm,
        minHeight: 56,
        paddingHorizontal: space.lg,
        paddingVertical: space.md,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: colors.border,
      }}
    >
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220, minWidth: 0, gap: 2, opacity: disabled ? 0.5 : 1 }}>
        <Text style={{ ...font.body, fontWeight: "500", color: colors.foreground }}>{label}</Text>
        {hint ? (
          <Text selectable style={{ ...font.caption, color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {children ? <View style={{ marginLeft: "auto", maxWidth: "100%", flexShrink: 1, alignItems: "flex-end" }}>{children}</View> : null}
    </View>
  );
}

export function ConsoleSwitch({
  visual,
  label,
  value,
  disabled = false,
  onValueChange,
}: {
  visual: ConsoleVisualTheme;
  /** Accessible name; the visible label sits in the row. */
  label: string;
  value: boolean;
  disabled?: boolean;
  onValueChange(next: boolean): void;
}) {
  const { colors } = visual;
  const knob = 16;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={() => onValueChange(!value)}
      style={(state) => ({
        width: 36,
        height: 20,
        padding: 2,
        justifyContent: "center",
        borderRadius: 10,
        backgroundColor: value ? colors.accent : visual.borderStrong,
        opacity: disabled ? 0.45 : (state as PressState).hovered ? 0.88 : 1,
      })}
    >
      <View
        style={{
          alignSelf: value ? "flex-end" : "flex-start",
          width: knob,
          height: knob,
          borderRadius: knob / 2,
          backgroundColor: value ? colors.accentForeground : "#FFFFFF",
          ...(visual.isDark ? null : { shadowColor: "#0F172A", shadowOpacity: 0.18, shadowRadius: 2, shadowOffset: { width: 0, height: 1 } }),
        }}
      />
    </Pressable>
  );
}

export interface ConsoleSelectOption<Value extends string> {
  value: Value;
  label: string;
  description?: string;
}

/**
 * A compact dropdown. The trigger paints with `colors`; the option list opens in the host's Modal and
 * paints with `modalColors`, so it stays readable whatever theme Paseo uses. `inline` lists the
 * options under the trigger instead, for pickers that already live inside a Modal.
 */
export function ConsoleSelect<Value extends string>({
  colors,
  modalColors,
  title,
  value,
  options,
  disabled = false,
  inline = false,
  onValueChange,
}: {
  colors: Colors;
  modalColors: Colors;
  /** Modal title and accessible name. */
  title: string;
  value: Value;
  options: ReadonlyArray<ConsoleSelectOption<Value>>;
  disabled?: boolean;
  inline?: boolean;
  onValueChange(next: Value): void;
}) {
  const [open, setOpen] = useState(false);
  // A value the options no longer offer (a model that left the catalog) still shows as itself.
  const current = options.find((option) => option.value === value)?.label ?? value;
  const pick = (next: Value) => {
    setOpen(false);
    if (next !== value) onValueChange(next);
  };
  const list = (palette: Colors) =>
    options.map((option) => {
      const selected = option.value === value;
      return (
        <Pressable
          key={option.value}
          accessibilityRole="button"
          accessibilityState={{ selected }}
          onPress={() => pick(option.value)}
          style={(state) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            minHeight: 44,
            paddingHorizontal: space.md,
            paddingVertical: space.xs,
            borderRadius: radius.md,
            backgroundColor: selected
              ? tint(palette.accent, 0.12)
              : state.pressed || (state as PressState).hovered
                ? tint(palette.foreground, 0.06)
                : "transparent",
          })}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text style={{ ...font.body, fontWeight: selected ? "600" : "400", color: palette.foreground }}>{option.label}</Text>
            {option.description ? (
              <Text style={{ ...font.caption, color: palette.foregroundMuted }}>{option.description}</Text>
            ) : null}
          </View>
          {selected ? <Icon name="Check" size={16} color={palette.accent} /> : null}
        </Pressable>
      );
    });
  return (
    <View style={{ maxWidth: "100%" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}: ${current}`}
        accessibilityState={{ expanded: open, disabled }}
        disabled={disabled}
        onPress={() => setOpen((shown) => !shown)}
        style={(state) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 32,
          maxWidth: "100%",
          paddingHorizontal: space.md,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: open || (state as PressState).hovered ? tint(colors.foreground, 0.22) : colors.border,
          backgroundColor: colors.surface2,
          opacity: disabled ? 0.45 : 1,
        })}
      >
        <Text numberOfLines={1} style={{ ...font.small, fontWeight: "500", color: colors.foreground, flexShrink: 1 }}>
          {current}
        </Text>
        <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
      </Pressable>
      {open && inline ? (
        <View
          style={{
            marginTop: space.xs,
            padding: space.xs,
            gap: 2,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          {list(colors)}
        </View>
      ) : null}
      {open && !inline ? (
        <Modal open title={title} onOpenChange={setOpen}>
          <Modal.Content>
            <View style={{ gap: 2 }}>{list(modalColors)}</View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
