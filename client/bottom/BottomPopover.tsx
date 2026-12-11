import type { PluginComposerItemProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Modal, Pressable, View, useWindowDimensions } from "react-native";
import { radius, space, tint } from "../theme";
import { computePopoverRect, isSheetLayout, type AnchorRect } from "./geometry";
import { closePopover, openPopover, usePopoverOpen } from "./popoverState";

export interface BottomPopoverProps {
  popoverKey: string;
  theme: PluginComposerItemProps["theme"];
  layout: PluginComposerItemProps["layout"];
  preferredWidth?: number;
  accessibilityLabel: string;
  closeLabel: string;
  trigger: (state: { open: boolean; pressed: boolean; hovered?: boolean }) => ReactNode;
  triggerStyle?: (state: { open: boolean; pressed: boolean; hovered?: boolean }) => Record<string, unknown>;
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}

export function BottomPopover({
  popoverKey,
  theme,
  layout,
  preferredWidth = 340,
  accessibilityLabel,
  closeLabel,
  trigger,
  triggerStyle,
  header,
  footer,
  children,
}: BottomPopoverProps) {
  const { colors } = theme;
  const open = usePopoverOpen(popoverKey);
  const anchorRef = useRef<View>(null);
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(null);
  const windowSize = useWindowDimensions();
  const prevWindowRef = useRef(windowSize);
  const sheet = isSheetLayout(layout);

  useEffect(() => {
    const prev = prevWindowRef.current;
    prevWindowRef.current = windowSize;
    if (open && (prev.width !== windowSize.width || prev.height !== windowSize.height)) {
      closePopover(popoverKey);
    }
  }, [open, popoverKey, windowSize]);

  useEffect(() => () => closePopover(popoverKey), [popoverKey]);

  const handlePress = () => {
    if (open) {
      closePopover(popoverKey);
      return;
    }
    if (sheet) {
      openPopover(popoverKey);
      return;
    }
    // Measure strictly on user press; background tabs mount hidden instances whose rects are 0,0.
    anchorRef.current?.measureInWindow((x, y, width, height) => {
      setAnchorRect({ x, y, width, height });
      openPopover(popoverKey);
    });
  };

  const rect = !sheet && anchorRect ? computePopoverRect(anchorRect, windowSize, preferredWidth) : null;
  const modalVisible = open && (sheet || rect !== null);

  return (
    <View ref={anchorRef} collapsable={false}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded: open }}
        onPress={handlePress}
        style={(state) => {
          const hovered = (state as { hovered?: boolean }).hovered;
          const base = {
            flexDirection: "row" as const,
            alignItems: "center" as const,
            gap: 5,
            paddingHorizontal: space.sm,
            paddingVertical: 4,
            borderRadius: radius.md,
            backgroundColor: open
              ? tint(colors.foreground, 0.08)
              : state.pressed || hovered
                ? tint(colors.foreground, 0.05)
                : "transparent",
          };
          return triggerStyle ? { ...base, ...triggerStyle({ open, pressed: state.pressed, hovered }) } : base;
        }}
      >
        {(state) =>
          trigger({
            open,
            pressed: state.pressed,
            hovered: (state as { hovered?: boolean }).hovered,
          })
        }
      </Pressable>

      <Modal
        transparent
        animationType="none"
        visible={modalVisible}
        onRequestClose={() => closePopover(popoverKey)}
      >
        <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={closeLabel}
            onPress={() => closePopover(popoverKey)}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: sheet ? tint("#000000", 0.3) : "transparent",
            }}
          />

          <View
            style={
              sheet
                ? {
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    maxHeight: Math.round(windowSize.height * 0.8),
                    backgroundColor: colors.surface0,
                    borderTopLeftRadius: radius.xl,
                    borderTopRightRadius: radius.xl,
                    borderWidth: 1,
                    borderBottomWidth: 0,
                    borderColor: colors.border,
                    overflow: "hidden",
                  }
                : {
                    position: "absolute",
                    left: rect!.left,
                    bottom: rect!.bottom,
                    width: rect!.width,
                    maxHeight: rect!.maxHeight,
                    backgroundColor: colors.surface0,
                    borderRadius: radius.xl,
                    borderWidth: 1,
                    borderColor: colors.border,
                    overflow: "hidden",
                    shadowColor: "#000000",
                    shadowOpacity: 0.16,
                    shadowRadius: 24,
                    shadowOffset: { width: 0, height: 10 },
                    elevation: 8,
                  }
            }
          >
            {header}
            <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ padding: 14, gap: 14 }}>
              {children}
            </ScrollView>
            {footer}
          </View>
        </View>
      </Modal>
    </View>
  );
}
