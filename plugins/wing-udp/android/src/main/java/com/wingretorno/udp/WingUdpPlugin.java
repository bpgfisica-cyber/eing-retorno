package com.wingretorno.udp;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.wifi.WifiManager;
import android.util.Base64;
import android.view.WindowManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.io.InputStream;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * UDP mínimo para conversar com a Behringer WING pelo Wi-Fi:
 * bind, send, setBroadcast, close, getBroadcastAddresses + keepAwake (tela acesa).
 * Os bytes atravessam a ponte em base64. Pacotes recebidos chegam pelo evento "packet".
 */
@CapacitorPlugin(name = "WingUdp")
public class WingUdpPlugin extends Plugin {
    private DatagramSocket socket;
    private Thread receiver;
    private final ExecutorService sender = Executors.newSingleThreadExecutor();
    private WifiManager.MulticastLock multicastLock;
    private String boundTo = "padrão";

    /**
     * Rede Wi-Fi (ou cabo). Quando o Wi-Fi não tem internet (roteador da mesa), o Android
     * manda o tráfego dos apps pelos dados móveis. Prendendo os sockets ao Wi-Fi, a mesa é
     * sempre alcançada, com ou sem 4G/5G ligado.
     */
    private Network localNetwork() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getContext().getApplicationContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return null;
            Network eth = null;
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities c = cm.getNetworkCapabilities(n);
                if (c == null) continue;
                if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return n;
                if (c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) eth = n;
            }
            return eth;
        } catch (Exception e) {
            return null;
        }
    }
    // TCP (protocolo nativo da WING, porta 2222) — usado para pedir os medidores
    private Socket tcp;
    private final ExecutorService tcpSender = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void bind(PluginCall call) {
        int port = call.getInt("port", 0);
        try {
            closeSocket();
            DatagramSocket s = new DatagramSocket(null);
            s.setReuseAddress(true);
            s.bind(new InetSocketAddress(port));
            Network net = localNetwork();
            boundTo = "padrão";
            if (net != null) {
                try { net.bindSocket(s); boundTo = "wifi"; } catch (Exception e) { boundTo = "padrão (" + e.getMessage() + ")"; }
            }
            socket = s;
            startReceiver(s);
            acquireMulticastLock();
            JSObject ret = new JSObject();
            ret.put("port", s.getLocalPort());
            ret.put("network", boundTo);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("bind falhou: " + e.getMessage());
        }
    }

    private void startReceiver(final DatagramSocket s) {
        receiver = new Thread(() -> {
            byte[] buf = new byte[65535];
            while (!s.isClosed()) {
                try {
                    DatagramPacket p = new DatagramPacket(buf, buf.length);
                    s.receive(p);
                    JSObject ev = new JSObject();
                    ev.put("data", Base64.encodeToString(Arrays.copyOf(p.getData(), p.getLength()), Base64.NO_WRAP));
                    ev.put("address", p.getAddress().getHostAddress());
                    ev.put("port", p.getPort());
                    notifyListeners("packet", ev);
                } catch (Exception e) {
                    if (s.isClosed()) break;
                }
            }
        }, "wing-udp-rx");
        receiver.setDaemon(true);
        receiver.start();
    }

    @PluginMethod
    public void send(PluginCall call) {
        final DatagramSocket s = socket;
        final String address = call.getString("address");
        final Integer port = call.getInt("port");
        final String data = call.getString("data");
        if (s == null || address == null || port == null || data == null) {
            call.reject("socket fechado ou parâmetros inválidos");
            return;
        }
        final byte[] bytes = Base64.decode(data, Base64.NO_WRAP);
        sender.execute(() -> {
            try {
                s.send(new DatagramPacket(bytes, bytes.length, InetAddress.getByName(address), port));
            } catch (Exception ignored) {
                // UDP: perda é tratada pelo keep-alive/ressincronização do app
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void setBroadcast(PluginCall call) {
        try {
            if (socket != null) socket.setBroadcast(call.getBoolean("enabled", true));
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    @PluginMethod
    public void getBroadcastAddresses(PluginCall call) {
        JSArray list = new JSArray();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    InetAddress b = ia.getBroadcast();
                    if (b != null) list.put(b.getHostAddress());
                }
            }
        } catch (Exception ignored) {}
        JSObject ret = new JSObject();
        ret.put("addresses", list);
        call.resolve(ret);
    }

    @PluginMethod
    public void netInfo(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("network", boundTo);
        ret.put("wifiFound", localNetwork() != null);
        call.resolve(ret);
    }

    @PluginMethod
    public void close(PluginCall call) {
        closeSocket();
        call.resolve();
    }

    @PluginMethod
    public void keepAwake(PluginCall call) {
        final boolean on = call.getBoolean("enabled", true);
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
        call.resolve();
    }

    @PluginMethod
    public void tcpConnect(PluginCall call) {
        final String host = call.getString("host");
        final int port = call.getInt("port", 2222);
        final int timeout = call.getInt("timeout", 4000);
        if (host == null) { call.reject("host obrigatório"); return; }
        new Thread(() -> {
            try {
                closeTcp();
                Network net = localNetwork();
                Socket s = net != null ? net.getSocketFactory().createSocket() : new Socket();
                s.setTcpNoDelay(true);
                s.connect(new InetSocketAddress(host, port), timeout);
                tcp = s;
                startTcpReader(s);
                call.resolve();
            } catch (Exception e) {
                call.reject("tcp falhou: " + e.getMessage());
            }
        }, "wing-tcp-connect").start();
    }

    /** A WING também envia dados pelo TCP: lemos e descartamos para não travar o buffer. */
    private void startTcpReader(final Socket s) {
        Thread t = new Thread(() -> {
            byte[] buf = new byte[8192];
            try {
                InputStream in = s.getInputStream();
                while (!s.isClosed() && in.read(buf) >= 0) { /* descarta */ }
            } catch (Exception ignored) {}
            if (tcp == s) {
                closeTcp();
                notifyListeners("tcpClosed", new JSObject());
            }
        }, "wing-tcp-rx");
        t.setDaemon(true);
        t.start();
    }

    @PluginMethod
    public void tcpSend(PluginCall call) {
        final Socket s = tcp;
        final String data = call.getString("data");
        if (s == null || data == null) { call.reject("tcp fechado"); return; }
        final byte[] bytes = Base64.decode(data, Base64.NO_WRAP);
        tcpSender.execute(() -> {
            try {
                s.getOutputStream().write(bytes);
                s.getOutputStream().flush();
            } catch (Exception e) {
                if (tcp == s) { closeTcp(); notifyListeners("tcpClosed", new JSObject()); }
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void tcpClose(PluginCall call) {
        closeTcp();
        call.resolve();
    }

    private void closeTcp() {
        Socket s = tcp;
        tcp = null;
        if (s != null) { try { s.close(); } catch (Exception ignored) {} }
    }

    private void acquireMulticastLock() {
        try {
            if (multicastLock != null && multicastLock.isHeld()) return;
            WifiManager wm = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            multicastLock = wm.createMulticastLock("wing-retorno");
            multicastLock.setReferenceCounted(false);
            multicastLock.acquire();
        } catch (Exception ignored) {}
    }

    private void closeSocket() {
        if (socket != null) {
            socket.close();
            socket = null;
        }
        if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
    }

    @Override
    protected void handleOnDestroy() {
        closeSocket();
        closeTcp();
        sender.shutdownNow();
        tcpSender.shutdownNow();
    }
}
