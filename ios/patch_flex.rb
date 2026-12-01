def patch_debug_toolkit_flex(installer, strict: true)
  # FLEX 5.22.10 crashes on iOS 26 when a view has zero-size bounds.
  snapshot_path = installer.sandbox.root + 'FLEX/Classes/ViewHierarchy/SnapshotExplorer/FHSView.m'
  return unless File.exist?(snapshot_path)

  source = File.read(snapshot_path)
  return if source.include?('if (CGRectIsEmpty(view.bounds)) return nil;')

  patched = source.sub("+ (UIImage *)_snapshotView:(UIView *)view {\n    UIView *superview",
                       "+ (UIImage *)_snapshotView:(UIView *)view {\n    if (CGRectIsEmpty(view.bounds)) return nil;\n    UIView *superview")
  if patched == source
    raise 'Unable to patch FLEX snapshot for zero-size views' if strict
    if defined?(Pod::UI)
      Pod::UI.warn '[react-native-debug-toolkit] Skipped FLEX zero-size snapshot patch because FHSView.m did not match FLEX 5.22.10.'
    end
    return
  end

  mode = File.stat(snapshot_path).mode
  File.chmod(mode | 0o200, snapshot_path)
  File.write(snapshot_path, patched)
  File.chmod(mode, snapshot_path)
end
