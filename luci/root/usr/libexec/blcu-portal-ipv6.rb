#!/usr/bin/ruby
# OpenClash passes its generated, temporary YAML as the first argument.
require 'yaml'

module BlcuIPv6
  NAME = 'BLCU-IPv6-Prefer'.freeze

  def self.apply(config)
    return false unless config.is_a?(Hash) && config['mode'] == 'direct'
    return false unless config.dig('dns', 'enhanced-mode') == 'fake-ip'
    proxies = config['proxies'] ||= []
    groups = config['proxy-groups'] || []
    return false if (proxies + groups).any? { |entry| entry['name'] == NAME }

    # Enable the core's dual-stack resolver without changing LAN DNS replies.
    config['ipv6'] = true
    proxies << { 'name' => NAME, 'type' => 'direct', 'ip-version' => 'ipv6-prefer' }
    # Built-in DIRECT cannot be redefined. Keep non-TCP traffic on DIRECT.
    config['mode'] = 'rule'
    config['rules'] = ["NETWORK,TCP,#{NAME}", 'MATCH,DIRECT']
    true
  end

  def self.update(path)
    return false unless File.dirname(path) == '/tmp' && !File.symlink?(path) && File.file?(path)
    config = YAML.safe_load(File.read(path), aliases: true)
    return false unless apply(config)

    temp = "#{path}.blcu-#{Process.pid}"
    File.open(temp, 'wx', 0o600) { |file| file.write(YAML.dump(config)) }
    File.rename(temp, path)
    true
  end
end

if __FILE__ == $PROGRAM_NAME
  begin
    warn 'BLCU: IPv6 preference skipped (mode or name conflict)' unless BlcuIPv6.update(ARGV.fetch(0))
  rescue StandardError => error
    warn "BLCU: IPv6 preference skipped (#{error.class})"
  end
end
