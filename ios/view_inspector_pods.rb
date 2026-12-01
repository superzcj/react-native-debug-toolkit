require 'json'
require_relative 'patch_flex'

# React Native reads the toolkit podspec during autolinking, before CocoaPods resolves
# the app targets. A configuration on a transitive dependency still links FLEX
# into the Release app, so declare it directly on the targets using the toolkit.
plugin = 'react-native-debug-toolkit'
flex_version = '5.22.10'
official_flex_source = { :git => 'https://github.com/FLEXTool/FLEX.git', :tag => flex_version }
disabled_flag = lambda do |value|
  value == false || (value.is_a?(String) && %w[false 0].include?(value.strip.downcase))
end

Pod::Installer::DEFAULT_PLUGINS[plugin] = {}

unless Pod::HooksManager.registrations&.dig(:pre_install)&.any? { |hook| hook.plugin_name == plugin }
  Pod::HooksManager.register(plugin, :pre_install) do |context|
    next if disabled_flag.call(ENV['DEBUG_TOOLKIT_IOS_VIEW_INSPECTOR'])

    targets = context.podfile.target_definition_list.reject(&:abstract?).select do |target|
      target.dependencies.map(&:root_name).include?(plugin)
    end
    next if targets.empty?

    installation_root = context.podfile.defined_in_file&.dirname ||
      (Pod::Config.instance.installation_root if defined?(Pod::Config))
    if installation_root
      properties = installation_root + 'Podfile.properties.json'
      if properties.file?
        begin
          parsed = JSON.parse(properties.read)
          next if parsed.is_a?(Hash) && disabled_flag.call(parsed['debugToolkit.iosViewInspector'])
        rescue JSON::ParserError
          # Ignore malformed host properties so unrelated files never break pod install.
        end
      end
    end

    # Read host declarations before adding anything a child target could inherit.
    flex_configurations = {}
    projects = {}
    targets.each do |target|
      pods = target.dependencies.map(&:root_name)

      if context.podfile.installation_options.integrate_targets? && installation_root
        inspector = Pod::Installer::Analyzer::TargetInspector.new(target, installation_root)
        project_path = inspector.compute_project_path
        project = (projects[project_path] ||= Xcodeproj::Project.open(project_path))
        configurations = inspector.compute_results(project).build_configurations
      else
        configurations = { 'Debug' => :debug, 'Release' => :release }.merge(target.build_configurations || {})
      end
      host_has_flex = pods.include?('FLEX')
      flex_configurations[target] = configurations.select do |name, type|
        (type == :debug && target.pod_whitelisted_for_configuration?(plugin, name)) ||
          (host_has_flex && target.pod_whitelisted_for_configuration?('FLEX', name))
      end.keys
    end

    flex_configurations.each do |target, names|
      unless target.dependencies.any? { |pod| pod.root_name == 'FLEX' }
        next if names.empty?
        target.store_pod('FLEX', flex_version, :configurations => names)
      end

      # CocoaPods merges parent whitelists. This target may classify a parent's
      # Debug configuration as Release, so apply its own selection during analysis.
      allowed = names.map(&:downcase)
      target.define_singleton_method(:pod_whitelisted_for_configuration?) do |pod_name, configuration|
        Pod::Specification.root_name(pod_name) == 'FLEX' ? allowed.include?(configuration.to_s.downcase) : super(pod_name, configuration)
      end
    end
  end
end

unless Pod::HooksManager.registrations&.dig(:post_install)&.any? { |hook| hook.plugin_name == plugin }
  Pod::HooksManager.register(plugin, :post_install) do |context|
    flex_spec = nil
    context.umbrella_targets.each do |target|
      next unless target.specs.any? { |spec| spec.name == plugin }
      flex_spec = target.specs.find { |spec| spec.name == 'FLEX' && spec.version.to_s == flex_version }
      break if flex_spec
    end
    next unless flex_spec

    patch_debug_toolkit_flex(context, strict: flex_spec.source == official_flex_source)
  end
end
