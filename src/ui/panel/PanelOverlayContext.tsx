import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { t } from '../../i18n';
import { Colors } from '../theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../theme/layout';

interface OverlayEntry {
  owner: symbol;
  node: React.ReactNode;
}

export interface PanelOverlayController {
  setOverlay: (owner: symbol, node: React.ReactNode | null) => void;
  getOverlay: () => OverlayEntry | null;
  subscribe: (listener: () => void) => () => void;
}

const PanelOverlayContext = createContext<PanelOverlayController | null>(null);

export function usePanelOverlay(): PanelOverlayController | null {
  return useContext(PanelOverlayContext);
}

function createPanelOverlayController(): PanelOverlayController {
  let current: OverlayEntry | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
  return {
    setOverlay(owner, node) {
      if (node === null) {
        if (current?.owner !== owner) {return;}
        current = null;
      } else {
        current = { owner, node };
      }
      notify();
    },
    getOverlay: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function PanelOverlaySlot({ controller }: { controller: PanelOverlayController }) {
  const [entry, setEntry] = useState<OverlayEntry | null>(() => controller.getOverlay());

  useEffect(() => {
    setEntry(controller.getOverlay());
    return controller.subscribe(() => {
      setEntry(controller.getOverlay());
    });
  }, [controller]);

  if (!entry) {return null;}

  return (
    <View style={styles.overlaySlot} testID="debug-panel-full-overlay">
      {entry.node}
    </View>
  );
}

/**
 * Provides a full-width overlay slot inside FloatPanelView covering both
 * FeatureRail and contentColumn without re-rendering children when overlay state changes.
 */
export function PanelOverlayHost({ children }: { children: React.ReactNode }) {
  const controllerRef = useRef<PanelOverlayController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createPanelOverlayController();
  }
  const controller = controllerRef.current;

  return (
    <PanelOverlayContext.Provider value={controller}>
      <View style={styles.container}>
        {children}
        <PanelOverlaySlot controller={controller} />
      </View>
    </PanelOverlayContext.Provider>
  );
}

export interface FullPanelDetailShellProps {
  onBack: () => void;
  header?: React.ReactNode;
  body: React.ReactNode;
  /** Render as absoluteFill when used inline without PanelOverlayHost. */
  absoluteFill?: boolean;
}

/**
 * Self-contained detail page shell whose slide-in animation starts only after mount,
 * avoiding cross-tree Animated.Value desync when rendered inside PanelOverlayHost.
 */
export function FullPanelDetailShell({
  onBack,
  header,
  body,
  absoluteFill = false,
}: FullPanelDetailShellProps) {
  const slideAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.spring(slideAnim, {
      toValue: 1,
      friction: 9,
      tension: 65,
      useNativeDriver: true,
    }).start();
  }, [slideAnim]);

  const translateX = slideAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [24, 0],
  });

  return (
    <Animated.View
      style={[
        absoluteFill ? styles.absoluteFill : styles.fullPanelDetail,
        { transform: [{ translateX }] },
      ]}
    >
      <View style={styles.detailWrap}>
        <View style={styles.detailHeader}>
          <TouchableOpacity
            onPress={onBack}
            style={styles.backBtn}
            activeOpacity={0.6}
            accessibilityRole="button"
          >
            <Text style={styles.backIcon}>‹</Text>
            <Text style={styles.backText}>{t('common.back')}</Text>
          </TouchableOpacity>
          {header}
        </View>
        {body}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    position: 'relative',
  },
  overlaySlot: {
    ...StyleSheet.absoluteFillObject,
    width: '100%',
    height: '100%',
    zIndex: 20,
    backgroundColor: Colors.background,
  },
  fullPanelDetail: {
    flex: 1,
    width: '100%',
    height: '100%',
    backgroundColor: Colors.background,
  },
  absoluteFill: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: Colors.background,
    zIndex: 20,
  },
  detailWrap: { flex: 1, backgroundColor: Colors.background },
  detailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.SM,
    paddingVertical: Spacing.SM,
    backgroundColor: Colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: Colors.panelDivider,
    gap: Spacing.SM,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.XS,
    paddingVertical: 2,
    borderRadius: Radius.SM,
  },
  backIcon: {
    fontSize: 22,
    fontWeight: FontWeight.regular,
    color: Colors.primary,
    marginTop: -2,
    marginRight: Spacing.XXS,
  },
  backText: {
    fontSize: FontSize.LG,
    color: Colors.primary,
    fontWeight: FontWeight.medium,
  },
});
