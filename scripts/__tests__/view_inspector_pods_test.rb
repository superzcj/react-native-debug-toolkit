require 'logger'
require 'json'
require 'tmpdir'
require 'fileutils'
require 'cocoapods'
require 'minitest/autorun'
require_relative '../../ios/view_inspector_pods'

class ViewInspectorPodsTest < Minitest::Test
  TOOLKIT = 'react-native-debug-toolkit'
  FLEX_VERSION = '5.22.10'
  OFFICIAL_FLEX_SOURCE = { :git => 'https://github.com/FLEXTool/FLEX.git', :tag => FLEX_VERSION }.freeze

  def install(podfile_path: Pathname.new(__dir__) + 'Podfile', &targets)
    podfile = Pod::Podfile.new(podfile_path) do
      install! 'cocoapods', :integrate_targets => false
      platform :ios, '15.1'
      project 'Host', 'Debug-QA' => :debug
      instance_eval(&targets)
    end
    context = Pod::Installer::PreInstallHooksContext.new(podfile, nil, nil, nil)
    Pod::HooksManager.run(:pre_install, context, TOOLKIT => {})
    podfile.target_definitions
  end

  def with_env(key, value)
    previous = ENV[key]
    value.nil? ? ENV.delete(key) : ENV[key] = value
    yield
  ensure
    previous.nil? ? ENV.delete(key) : ENV[key] = previous
  end

  def flex_configurations(target, pod_name = 'FLEX')
    return [] unless target.dependencies.any? { |pod| pod.root_name == 'FLEX' }
    %w[Debug Debug-QA Release].select { |name| target.pod_whitelisted_for_configuration?(pod_name, name) }
  end

  def test_children_use_their_own_debug_mapping_in_both_directions
    targets = install do
      target 'Host' do
        project 'Host', 'Debug-QA' => :release
        pod TOOLKIT
        target 'Companion' do
          project 'Host', 'Debug-QA' => :debug
          target 'Widget' do
            project 'Host', 'Debug-QA' => :release
          end
        end
      end
    end
    assert_equal %w[Debug], flex_configurations(targets['Host'])
    assert_equal %w[Debug Debug-QA], flex_configurations(targets['Companion'])
    assert_equal %w[Debug], flex_configurations(targets['Widget'])
    assert_equal %w[Debug], flex_configurations(targets['Widget'], 'FLEX/Core')
  end

  def test_extends_host_flex_without_redeclaring_it_or_removing_host_configurations
    targets = install do
      abstract_target 'Shared' do
        pod 'FLEX', :path => '../HostFLEX', :configurations => %w[Debug Release]
        target 'Host' do
          pod TOOLKIT
        end
        target 'Other' do
        end
      end
    end
    host = targets['Host']
    assert_equal %w[Debug Debug-QA Release], flex_configurations(host)
    assert_equal %w[Debug Release], flex_configurations(targets['Other'])
    assert_equal [{ :path => '../HostFLEX' }], host.dependencies.select { |pod| pod.name == 'FLEX' }.map(&:external_source)
  end

  def test_limits_flex_to_configurations_that_link_the_toolkit
    targets = install do
      target 'DebugOnly' do
        pod TOOLKIT, :configurations => ['Debug']
      end
      target 'ReleaseOnly' do
        pod TOOLKIT, :configurations => ['Release']
      end
    end
    assert_equal %w[Debug], flex_configurations(targets['DebugOnly'])
    refute_includes targets['ReleaseOnly'].dependencies.map(&:name), 'FLEX'
  end

  def test_handles_synthetic_podfile_without_defined_in_file
    targets_without_toolkit = install(podfile_path: nil) do
      target 'Unrelated' do
        pod 'OtherPod'
      end
    end
    refute_includes targets_without_toolkit['Unrelated'].dependencies.map(&:root_name), 'FLEX'

    targets_with_toolkit = install(podfile_path: nil) do
      target 'SyntheticApp' do
        pod TOOLKIT
      end
    end
    assert_equal %w[Debug Debug-QA], flex_configurations(targets_with_toolkit['SyntheticApp'])
  end

  def test_env_opt_out_skips_flex_injection
    %w[false FALSE 0].each do |flag|
      with_env('DEBUG_TOOLKIT_IOS_VIEW_INSPECTOR', flag) do
        targets = install do
          target 'App' do
            pod TOOLKIT
          end
        end
        refute_includes targets['App'].dependencies.map(&:root_name), 'FLEX'
      end
    end
  end

  def test_podfile_properties_supports_string_and_boolean_opt_out_and_ignores_invalid_json
    ['false', false].each do |value|
      Dir.mktmpdir do |dir|
        File.write(File.join(dir, 'Podfile.properties.json'), JSON.generate('debugToolkit.iosViewInspector' => value))
        targets = install(podfile_path: Pathname.new(dir) + 'Podfile') do
          target 'App' do
            pod TOOLKIT
          end
        end
        refute_includes targets['App'].dependencies.map(&:root_name), 'FLEX'
      end
    end

    Dir.mktmpdir do |dir|
      File.write(File.join(dir, 'Podfile.properties.json'), '{not-valid-json')
      targets = install(podfile_path: Pathname.new(dir) + 'Podfile') do
        target 'App' do
          pod TOOLKIT
        end
      end
      assert_equal %w[Debug Debug-QA], flex_configurations(targets['App'])
    end
  end

  def test_does_not_register_duplicate_hooks_when_loaded_again
    load File.expand_path('../../ios/view_inspector_pods.rb', __dir__)
    pre_hooks = Pod::HooksManager.registrations[:pre_install].select { |h| h.plugin_name == TOOLKIT }
    post_hooks = Pod::HooksManager.registrations[:post_install].select { |h| h.plugin_name == TOOLKIT }
    assert_equal 1, pre_hooks.length
    assert_equal 1, post_hooks.length
  end

  def test_caches_opened_xcodeproj_across_multiple_targets
    Dir.mktmpdir do |dir|
      open_count = 0
      project_path = Pathname.new(dir) + 'Shared.xcodeproj'
      fake_results = Struct.new(:build_configurations).new({ 'Debug' => :debug, 'Release' => :release })
      fake_inspector = Struct.new(:project_path, :results) do
        def compute_project_path = project_path
        def compute_results(_project) = results
      end.new(project_path, fake_results)

      podfile = Pod::Podfile.new(Pathname.new(dir) + 'Podfile') do
        platform :ios, '15.1'
        target 'App' do
          pod TOOLKIT
          target 'AppTests' do
            inherit! :complete
          end
        end
      end
      context = Pod::Installer::PreInstallHooksContext.new(podfile, nil, nil, nil)

      Pod::Installer::Analyzer::TargetInspector.stub(:new, fake_inspector) do
        Xcodeproj::Project.stub(:open, lambda { |_path| open_count += 1; Object.new }) do
          Pod::HooksManager.run(:pre_install, context, TOOLKIT => {})
        end
      end

      assert_equal 1, open_count
      assert_equal %w[Debug], flex_configurations(podfile.target_definitions['App'])
      assert_equal %w[Debug], flex_configurations(podfile.target_definitions['AppTests'])
    end
  end

  def test_post_install_patches_official_flex_and_skips_custom_fork_mismatch_without_raising
    spec_class = Struct.new(:name, :version, :source)
    umbrella_class = Struct.new(:specs)
    sandbox_class = Struct.new(:root)
    context_class = Struct.new(:sandbox, :umbrella_targets)

    Dir.mktmpdir do |dir|
      root = Pathname.new(dir)
      fhs_path = root + 'FLEX/Classes/ViewHierarchy/SnapshotExplorer/FHSView.m'
      FileUtils.mkdir_p(fhs_path.dirname)
      File.write(fhs_path, "+ (UIImage *)_snapshotView:(UIView *)view {\n    UIView *superview\n}")

      official_context = context_class.new(
        sandbox_class.new(root),
        [umbrella_class.new([
          spec_class.new(TOOLKIT, '4.3.0', {}),
          spec_class.new('FLEX', FLEX_VERSION, OFFICIAL_FLEX_SOURCE),
        ])]
      )
      Pod::HooksManager.run(:post_install, official_context, TOOLKIT => {})
      assert_includes File.read(fhs_path), 'if (CGRectIsEmpty(view.bounds)) return nil;'
    end

    Dir.mktmpdir do |dir|
      root = Pathname.new(dir)
      fhs_path = root + 'FLEX/Classes/ViewHierarchy/SnapshotExplorer/FHSView.m'
      FileUtils.mkdir_p(fhs_path.dirname)
      custom_source = "+ (UIImage *)_snapshotView:(UIView *)view {\n    // host custom fork\n}"
      File.write(fhs_path, custom_source)

      fork_context = context_class.new(
        sandbox_class.new(root),
        [umbrella_class.new([
          spec_class.new(TOOLKIT, '4.3.0', {}),
          spec_class.new('FLEX', FLEX_VERSION, { :git => 'https://example.com/custom-flex.git', :tag => FLEX_VERSION }),
        ])]
      )
      Pod::HooksManager.run(:post_install, fork_context, TOOLKIT => {})
      assert_equal custom_source, File.read(fhs_path)
    end
  end
end
