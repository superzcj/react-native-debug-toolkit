import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  Animated,
} from 'react-native';
import { Colors } from '../theme/colors';
import { FontSize, FontWeight, Radius, Spacing } from '../theme/layout';
import { FullPanelDetailShell, usePanelOverlay } from '../panel/PanelOverlayContext';
import { useSlideDetailAnimation } from './useSlideDetailAnimation';
import { t } from '../../i18n';

interface LogListItem {
  id: string;
}

interface LogListScreenProps<T extends LogListItem> {
  data: T[];
  renderRow: (item: T) => React.ReactElement;
  renderListHeader?: () => React.ReactElement;
  renderDetailHeader?: (item: T) => React.ReactNode;
  renderDetailBody: (item: T) => React.ReactElement;
  emptyText: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
  reversed?: boolean;
  /** 'fullPanel' renders detail above FeatureRail via PanelOverlayHost when available. */
  detailPresentation?: 'inline' | 'fullPanel';
}

export function LogListScreen<T extends LogListItem>({
  data,
  renderRow,
  renderListHeader,
  renderDetailHeader,
  renderDetailBody,
  emptyText,
  emptyActionLabel,
  onEmptyAction,
  reversed = true,
  detailPresentation = 'inline',
}: LogListScreenProps<T>) {
  const [selected, setSelected] = useState<T | null>(null);
  const panelOverlay = usePanelOverlay();
  const useFullPanel = detailPresentation === 'fullPanel' && panelOverlay !== null;
  const { detailTranslateX, listTranslateX, listOpacity } = useSlideDetailAnimation(
    useFullPanel ? null : selected,
  );
  const overlayOwnerRef = useRef<symbol | null>(null);
  if (!overlayOwnerRef.current) {
    overlayOwnerRef.current = Symbol('LogListScreenDetail');
  }
  const renderDetailHeaderRef = useRef(renderDetailHeader);
  renderDetailHeaderRef.current = renderDetailHeader;
  const renderDetailBodyRef = useRef(renderDetailBody);
  renderDetailBodyRef.current = renderDetailBody;

  const displayData = useMemo(
    () => (reversed ? [...data].reverse() : data),
    [data, reversed],
  );

  useEffect(() => {
    if (!panelOverlay) { return; }
    const owner = overlayOwnerRef.current!;
    if (useFullPanel && selected) {
      panelOverlay.setOverlay(
        owner,
        <FullPanelDetailShell
          key={selected.id}
          onBack={() => setSelected(null)}
          header={renderDetailHeaderRef.current?.(selected)}
          body={renderDetailBodyRef.current(selected)}
        />,
      );
    } else {
      panelOverlay.setOverlay(owner, null);
    }
    return () => {
      panelOverlay.setOverlay(owner, null);
    };
  }, [panelOverlay, useFullPanel, selected]);

  return (
    <View style={styles.container}>
      <Animated.View
        style={[
          styles.listWrap,
          !useFullPanel && selected
            ? { opacity: listOpacity, transform: [{ translateX: listTranslateX }] }
            : null,
        ]}
      >
        {renderListHeader?.()}
        {displayData.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={styles.emptyIcon}>—</Text>
            <Text style={styles.empty}>{emptyText}</Text>
            {emptyActionLabel && onEmptyAction ? (
              <TouchableOpacity
                style={styles.emptyActionBtn}
                onPress={onEmptyAction}
                activeOpacity={0.7}
              >
                <Text style={styles.emptyActionText}>{emptyActionLabel}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : (
          <FlatList
            data={displayData}
            renderItem={({ item }) => (
              <TouchableOpacity
                style={styles.card}
                onPress={() => setSelected(item)}
                activeOpacity={0.6}
              >
                {renderRow(item)}
              </TouchableOpacity>
            )}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContent}
            initialNumToRender={20}
            maxToRenderPerBatch={10}
            windowSize={5}
            removeClippedSubviews={true}
          />
        )}
      </Animated.View>

      {!useFullPanel && selected ? (
        <Animated.View
          key={selected.id}
          style={[styles.detailOverlay, { transform: [{ translateX: detailTranslateX }] }]}
        >
          <View style={styles.detailWrap}>
            <View style={styles.detailHeader}>
              <TouchableOpacity
                onPress={() => setSelected(null)}
                style={styles.backBtn}
                activeOpacity={0.6}
              >
                <Text style={styles.backIcon}>‹</Text>
                <Text style={styles.backText}>{t('common.back')}</Text>
              </TouchableOpacity>
              {renderDetailHeader?.(selected)}
            </View>
            {renderDetailBody(selected)}
          </View>
        </Animated.View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  listWrap: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  listContent: { padding: Spacing.SM },
  emptyContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.LG },
  emptyIcon: { fontSize: 32, color: Colors.textMuted, marginBottom: Spacing.XS },
  empty: { textAlign: 'center', color: Colors.textMuted, fontSize: FontSize.SM },
  emptyActionBtn: {
    marginTop: Spacing.SM,
    paddingHorizontal: Spacing.MD,
    paddingVertical: Spacing.XS,
    borderRadius: Radius.SM,
    backgroundColor: Colors.primaryGhost,
  },
  emptyActionText: {
    fontSize: FontSize.SM,
    fontWeight: FontWeight.semibold,
    color: Colors.primary,
  },
  card: {
    backgroundColor: Colors.surface,
    borderRadius: Radius.MD,
    borderWidth: 1,
    borderColor: Colors.borderLight,
    marginBottom: Spacing.SM,
    overflow: 'hidden',
  },
  detailOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: Colors.background,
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
