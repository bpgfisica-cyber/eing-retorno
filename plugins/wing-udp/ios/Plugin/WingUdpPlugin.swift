import Foundation
import UIKit
import Capacitor
import Darwin
import Network

/// UDP mínimo (sockets BSD) para conversar com a Behringer WING pelo Wi-Fi,
/// + keepAwake (tela acesa). Bytes em base64; recepção pelo evento "packet".
/// Observação iOS: broadcast exige o entitlement com.apple.developer.networking.multicast
/// (pedido à Apple). Sem ele, a descoberta automática não funciona e usa-se o IP manual.
@objc(WingUdpPlugin)
public class WingUdpPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "WingUdpPlugin"
    public let jsName = "WingUdp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "bind", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBroadcast", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getBroadcastAddresses", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keepAwake", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tcpConnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tcpSend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "tcpClose", returnType: CAPPluginReturnPromise),
    ]

    private var fd: Int32 = -1
    private var source: DispatchSourceRead?
    private let queue = DispatchQueue(label: "wing.udp")
    // TCP (protocolo nativo da WING, porta 2222) — usado para pedir os medidores
    private var tcp: NWConnection?

    @objc func bind(_ call: CAPPluginCall) {
        let port = call.getInt("port") ?? 0
        queue.async {
            self.closeSocket()
            let s = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
            guard s >= 0 else { call.reject("socket() falhou"); return }
            var yes: Int32 = 1
            Darwin.setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = in_port_t(UInt16(port).bigEndian)
            addr.sin_addr = in_addr(s_addr: INADDR_ANY)
            let r = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            }
            guard r == 0 else { Darwin.close(s); call.reject("bind() falhou"); return }
            self.fd = s
            let src = DispatchSource.makeReadSource(fileDescriptor: s, queue: self.queue)
            src.setEventHandler { [weak self] in self?.readPacket() }
            src.setCancelHandler { Darwin.close(s) }
            src.resume()
            self.source = src
            call.resolve()
        }
    }

    private func readPacket() {
        guard fd >= 0 else { return }
        var buf = [UInt8](repeating: 0, count: 65535)
        var from = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let n = withUnsafeMutablePointer(to: &from) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.recvfrom(fd, &buf, buf.count, 0, $0, &len) }
        }
        guard n > 0 else { return }
        var ip = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        var a = from.sin_addr
        Darwin.inet_ntop(AF_INET, &a, &ip, socklen_t(INET_ADDRSTRLEN))
        notifyListeners("packet", data: [
            "data": Data(buf[0..<n]).base64EncodedString(),
            "address": String(cString: ip),
            "port": Int(UInt16(bigEndian: from.sin_port)),
        ])
    }

    @objc func send(_ call: CAPPluginCall) {
        guard let b64 = call.getString("data"), let bytes = Data(base64Encoded: b64),
              let address = call.getString("address"), let port = call.getInt("port") else {
            call.reject("parâmetros inválidos"); return
        }
        queue.async {
            guard self.fd >= 0 else { return }
            var to = sockaddr_in()
            to.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            to.sin_family = sa_family_t(AF_INET)
            to.sin_port = in_port_t(UInt16(port).bigEndian)
            guard Darwin.inet_pton(AF_INET, address, &to.sin_addr) == 1 else { return }
            _ = bytes.withUnsafeBytes { p in
                withUnsafePointer(to: &to) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        Darwin.sendto(self.fd, p.baseAddress, bytes.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
        }
        call.resolve()
    }

    @objc func setBroadcast(_ call: CAPPluginCall) {
        var on: Int32 = (call.getBool("enabled") ?? true) ? 1 : 0
        queue.async {
            if self.fd >= 0 { Darwin.setsockopt(self.fd, SOL_SOCKET, SO_BROADCAST, &on, socklen_t(MemoryLayout<Int32>.size)) }
            call.resolve()
        }
    }

    @objc func getBroadcastAddresses(_ call: CAPPluginCall) {
        var list: [String] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        if Darwin.getifaddrs(&ifaddr) == 0, let first = ifaddr {
            var p: UnsafeMutablePointer<ifaddrs>? = first
            while let cur = p {
                let flags = Int32(cur.pointee.ifa_flags)
                if (flags & IFF_UP) != 0, (flags & IFF_BROADCAST) != 0, (flags & IFF_LOOPBACK) == 0,
                   let sa = cur.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET),
                   let bsa = cur.pointee.ifa_dstaddr {
                    var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                    if Darwin.getnameinfo(bsa, socklen_t(bsa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                        list.append(String(cString: host))
                    }
                }
                p = cur.pointee.ifa_next
            }
            Darwin.freeifaddrs(ifaddr)
        }
        call.resolve(["addresses": list])
    }

    @objc func close(_ call: CAPPluginCall) {
        queue.async {
            self.closeSocket()
            call.resolve()
        }
    }

    @objc func keepAwake(_ call: CAPPluginCall) {
        let on = call.getBool("enabled") ?? true
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = on }
        call.resolve()
    }

    @objc func tcpConnect(_ call: CAPPluginCall) {
        guard let host = call.getString("host"), let p = NWEndpoint.Port(rawValue: UInt16(call.getInt("port") ?? 2222)) else {
            call.reject("parâmetros inválidos"); return
        }
        tcp?.cancel()
        let c = NWConnection(host: NWEndpoint.Host(host), port: p, using: .tcp)
        let answered = Answered()
        c.stateUpdateHandler = { [weak self] st in
            switch st {
            case .ready:
                if answered.mark() { call.resolve() }
                self?.tcpReceive(c)
            case .failed(let e):
                if answered.mark() { call.reject("tcp falhou: \(e)") } else { self?.tcpEnded(c) }
            case .cancelled:
                if answered.mark() { call.reject("tcp cancelado") }
            default: break
            }
        }
        tcp = c
        c.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 5) {
            if answered.mark() { c.cancel(); call.reject("tcp: tempo esgotado") }
        }
    }

    /** A WING também envia dados pelo TCP: lemos e descartamos. */
    private func tcpReceive(_ c: NWConnection) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] _, _, isComplete, error in
            if isComplete || error != nil { self?.tcpEnded(c); return }
            self?.tcpReceive(c)
        }
    }

    private func tcpEnded(_ c: NWConnection) {
        guard tcp === c else { return }
        tcp = nil
        c.cancel()
        notifyListeners("tcpClosed", data: [:])
    }

    @objc func tcpSend(_ call: CAPPluginCall) {
        guard let c = tcp, let b64 = call.getString("data"), let bytes = Data(base64Encoded: b64) else {
            call.reject("tcp fechado"); return
        }
        c.send(content: bytes, completion: .contentProcessed { _ in })
        call.resolve()
    }

    @objc func tcpClose(_ call: CAPPluginCall) {
        tcp?.cancel()
        tcp = nil
        call.resolve()
    }

    private func closeSocket() {
        source?.cancel() // o cancelHandler fecha o descritor
        source = nil
        fd = -1
    }
}

/// Garante que a promise do tcpConnect seja respondida uma única vez.
private final class Answered {
    private var done = false
    private let lock = NSLock()
    func mark() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}
