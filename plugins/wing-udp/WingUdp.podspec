Pod::Spec.new do |s|
  s.name = 'WingUdp'
  s.version = '1.0.0'
  s.summary = 'UDP e tela acesa para o WING Retorno'
  s.license = 'MIT'
  s.homepage = 'https://github.com/'
  s.author = 'WING Retorno'
  s.source = { :git => 'https://github.com/', :tag => s.version.to_s }
  s.source_files = 'ios/Plugin/**/*.{swift,h,m}'
  s.ios.deployment_target = '14.0'
  s.dependency 'Capacitor'
  s.swift_version = '5.1'
end
