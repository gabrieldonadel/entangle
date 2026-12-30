import Darwin
import Foundation
import Network

extension NWParameters {
  /// Restricts a listener to IPv4.
  ///
  /// A dual-stack `NWListener` does not work on Tailscale's `utun` interface
  /// (seen on macOS 27.2): `newConnectionHandler` fires, but a TCP connection
  /// stays in `.preparing` until it times out and a UDP one never delivers its
  /// data. An IPv4 listener on the same port gets both. The phone dials IPv4
  /// whenever the Mac has it.
  func requireIPv4() {
    (defaultProtocolStack.internetProtocol as? NWProtocolIP.Options)?.version = .v4
  }
}

/// Looks up the Mac's own IPv4 addresses in the BSD `getifaddrs()` table.
enum NetworkInterfaces {
  /// The LAN-facing address: the first interface that is not a point-to-point
  /// link and looks wired or wireless (`en*`, `bridge*`). Used by the pairing
  /// QR code so the iPhone can connect without first scanning Bonjour.
  static func primaryIPv4() -> String? {
    firstIPv4 { name, isPointToPoint, _ in
      !isPointToPoint && (name.hasPrefix("en") || name.hasPrefix("bridge"))
    }
  }

  /// The Mac's Tailscale address, or nil when Tailscale is off. Tailscale
  /// numbers its tunnel from 100.64.0.0/10; other VPNs share the `utun` name.
  static func tailscaleIPv4() -> String? {
    firstIPv4 { name, _, address in
      let octets = address.split(separator: ".").compactMap { Int($0) }
      return name.hasPrefix("utun") && octets.count == 4
        && octets[0] == 100 && (64...127).contains(octets[1])
    }
  }

  /// First address of an up, running, non-loopback interface that matches.
  private static func firstIPv4(
    where matches: (_ name: String, _ isPointToPoint: Bool, _ address: String) -> Bool
  ) -> String? {
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
    defer { freeifaddrs(ifaddr) }

    var pointer: UnsafeMutablePointer<ifaddrs>? = first
    while let cursor = pointer {
      defer { pointer = cursor.pointee.ifa_next }

      let flags = Int32(cursor.pointee.ifa_flags)
      let isUp = (flags & IFF_UP) == IFF_UP
      let isRunning = (flags & IFF_RUNNING) == IFF_RUNNING
      let isLoopback = (flags & IFF_LOOPBACK) == IFF_LOOPBACK
      let isPointToPoint = (flags & IFF_POINTOPOINT) == IFF_POINTOPOINT
      guard isUp, isRunning, !isLoopback else { continue }

      guard let sockaddr = cursor.pointee.ifa_addr,
            sockaddr.pointee.sa_family == sa_family_t(AF_INET) else {
        continue
      }

      var hostBuffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      let result = getnameinfo(
        sockaddr,
        socklen_t(sockaddr.pointee.sa_len),
        &hostBuffer,
        socklen_t(hostBuffer.count),
        nil,
        0,
        NI_NUMERICHOST
      )
      guard result == 0 else { continue }
      let address = String(cString: hostBuffer)
      if matches(String(cString: cursor.pointee.ifa_name), isPointToPoint, address) {
        return address
      }
    }
    return nil
  }
}
