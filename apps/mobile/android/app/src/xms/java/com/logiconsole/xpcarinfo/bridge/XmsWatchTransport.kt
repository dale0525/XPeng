package com.logiconsole.xpcarinfo.bridge

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.xiaomi.xms.wearable.Wearable
import com.xiaomi.xms.wearable.auth.AuthApi
import com.xiaomi.xms.wearable.auth.Permission
import com.xiaomi.xms.wearable.message.MessageApi
import com.xiaomi.xms.wearable.message.OnMessageReceivedListener
import com.xiaomi.xms.wearable.node.DataItem
import com.xiaomi.xms.wearable.node.DataSubscribeResult
import com.xiaomi.xms.wearable.node.NodeApi
import com.xiaomi.xms.wearable.node.OnDataChangedListener

/**
 * XMS Wearable SDK 的 WatchTransport 实现。
 *
 * 这个文件位于 `src/xms/java`，只在构建时存在
 * `app/libs/xms-wearable-lib_1.4_release.aar` 才会编译；普通构建由
 * `WatchTransportFactory` 返回 null，不影响 App 的其它功能。
 *
 * 使用方式（见官方 interconnect demo）：
 * - `NodeApi.connectedNodes` 找当前连接的穿戴设备；
 * - `AuthApi.checkPermission/requestPermission` 申请 `DEVICE_MANAGER`；
 * - `MessageApi.addListener/sendMessage` 收发表端以 UTF-8 JSON 编码的消息；
 * - `NodeApi.subscribe(ITEM_CONNECTION)` 得知手表断开，清掉节点后 5 秒重试。
 *
 * 约定：所有状态变更都发生在主线程。XMS 的 Task 回调默认回到主线程；消息回调
 * 只把字符串转给上层（上层再 post 到主线程），不直接改这里的字段。
 */
class XmsWatchTransport(private val context: Context) : WatchTransport {
    private val handler = Handler(Looper.getMainLooper())
    private var running = false
    private var retryScheduled = false

    private var nodeApi: NodeApi? = null
    private var authApi: AuthApi? = null
    private var messageApi: MessageApi? = null

    private var nodeId: String? = null
    private var listenerRegistered = false
    private var subscribedNodeId: String? = null

    private var onMessage: ((String) -> Unit)? = null
    private var onStatus: ((Boolean, String?) -> Unit)? = null
    private var lastConnected: Boolean? = null
    private var lastError: String? = null

    private val messageListener = OnMessageReceivedListener { _, message ->
        onMessage?.invoke(String(message, Charsets.UTF_8))
    }

    private val retryRunnable = Runnable {
        retryScheduled = false
        if (running) ensureNode()
    }

    override val connected: Boolean
        get() = listenerRegistered && nodeId != null

    override fun start(onMessage: (String) -> Unit, onStatus: (Boolean, String?) -> Unit) {
        if (running) {
            onStatus(connected, null)
            return
        }
        this.onMessage = onMessage
        this.onStatus = onStatus
        running = true
        nodeApi = Wearable.getNodeApi(context)
        authApi = Wearable.getAuthApi(context)
        messageApi = Wearable.getMessageApi(context)
        handler.post { ensureNode() }
    }

    override fun stop() {
        if (!running) return
        running = false
        handler.removeCallbacks(retryRunnable)
        retryScheduled = false
        clearBoundNode()
        onMessage = null
        onStatus = null
        nodeApi = null
        authApi = null
        messageApi = null
    }

    override fun send(message: String): Boolean {
        val id = nodeId
        val api = messageApi
        if (!connected || id == null || api == null) return false
        return try {
            api.sendMessage(id, message.toByteArray(Charsets.UTF_8))
                .addOnFailureListener { e -> Log.w(TAG, "sendMessage failed: ${e.message}") }
            true
        } catch (e: Exception) {
            Log.w(TAG, "sendMessage threw: ${e.message}")
            false
        }
    }

    private fun ensureNode() {
        if (!running) return
        val api = nodeApi ?: return
        try {
            api.connectedNodes
                .addOnSuccessListener { nodes ->
                    if (running) {
                        val node = nodes.firstOrNull()
                        if (node == null) {
                            clearBoundNode()
                            emitStatus(false, null)
                            scheduleRetry()
                        } else {
                            bindNode(node.id)
                        }
                    }
                }
                .addOnFailureListener { e ->
                    if (running) {
                        emitStatus(false, e.message)
                        scheduleRetry()
                    }
                }
        } catch (e: Exception) {
            emitStatus(false, e.message)
            scheduleRetry()
        }
    }

    private fun bindNode(id: String) {
        if (!running) return
        if (nodeId == id && listenerRegistered) {
            emitStatus(true, null)
            // 上一次 subscribe 可能失败；保持连接期间也要确保断开事件有人听。
            subscribeConnection(id)
            return
        }
        clearBoundNode()
        nodeId = id
        val auth = authApi
        if (auth == null) {
            emitStatus(false, "XMS SDK 未初始化")
            scheduleRetry()
            return
        }
        try {
            auth.checkPermission(id, Permission.DEVICE_MANAGER)
                .addOnSuccessListener { granted ->
                    if (running) {
                        if (granted) registerMessageListener(id) else requestPermission(id)
                    }
                }
                .addOnFailureListener { e ->
                    if (running) {
                        emitStatus(false, e.message)
                        scheduleRetry()
                    }
                }
        } catch (e: Exception) {
            emitStatus(false, e.message)
            scheduleRetry()
        }
    }

    private fun requestPermission(id: String) {
        val auth = authApi ?: return
        try {
            auth.requestPermission(id, Permission.DEVICE_MANAGER)
                .addOnSuccessListener { permissions ->
                    if (running) {
                        if (permissions.any { it == Permission.DEVICE_MANAGER }) {
                            registerMessageListener(id)
                        } else {
                            emitStatus(false, "手表通信权限未授予")
                            scheduleRetry()
                        }
                    }
                }
                .addOnFailureListener { e ->
                    if (running) {
                        emitStatus(false, e.message)
                        scheduleRetry()
                    }
                }
        } catch (e: Exception) {
            emitStatus(false, e.message)
            scheduleRetry()
        }
    }

    private fun registerMessageListener(id: String) {
        val api = messageApi ?: return
        try {
            api.addListener(id, messageListener)
                .addOnSuccessListener {
                    if (!running) {
                        removeListenerQuietly(id)
                    } else {
                        listenerRegistered = true
                        emitStatus(true, null)
                        subscribeConnection(id)
                    }
                }
                .addOnFailureListener { e ->
                    if (running) {
                        listenerRegistered = false
                        emitStatus(false, e.message)
                        scheduleRetry()
                    }
                }
        } catch (e: Exception) {
            emitStatus(false, e.message)
            scheduleRetry()
        }
    }

    private fun subscribeConnection(id: String) {
        val api = nodeApi ?: return
        if (subscribedNodeId == id) return
        val listener = OnDataChangedListener { _, _, result ->
            if (running) {
                if (result.connectedStatus == DataSubscribeResult.RESULT_CONNECTION_CONNECTED) {
                    // 断开时已经把绑定清掉了；重连后重新走一遍设备发现/申请权限。
                    if (nodeId == null || !listenerRegistered) ensureNode()
                } else {
                    clearBoundNode()
                    emitStatus(false, null)
                    scheduleRetry()
                }
            }
        }
        try {
            api.subscribe(id, DataItem.ITEM_CONNECTION, listener)
                .addOnSuccessListener { subscribedNodeId = id }
                .addOnFailureListener { e ->
                    Log.w(TAG, "subscribe connection failed: ${e.message}")
                    scheduleRetry()
                }
        } catch (e: Exception) {
            Log.w(TAG, "subscribe connection threw: ${e.message}")
        }
    }

    private fun clearBoundNode() {
        val id = nodeId
        if (id != null) {
            removeListenerQuietly(id)
            if (subscribedNodeId == id) {
                unsubscribeQuietly(id)
            }
        }
        nodeId = null
        listenerRegistered = false
        subscribedNodeId = null
    }

    private fun removeListenerQuietly(id: String) {
        try {
            messageApi?.removeListener(id)
                ?.addOnFailureListener { e -> Log.w(TAG, "removeListener failed: ${e.message}") }
        } catch (e: Exception) {
            Log.w(TAG, "removeListener threw: ${e.message}")
        }
    }

    private fun unsubscribeQuietly(id: String) {
        try {
            nodeApi?.unsubscribe(id, DataItem.ITEM_CONNECTION)
                ?.addOnFailureListener { e -> Log.w(TAG, "unsubscribe failed: ${e.message}") }
        } catch (e: Exception) {
            Log.w(TAG, "unsubscribe threw: ${e.message}")
        }
    }

    private fun scheduleRetry() {
        if (!running || retryScheduled) return
        retryScheduled = true
        handler.postDelayed(retryRunnable, RETRY_MS)
    }

    private fun emitStatus(connected: Boolean, error: String?) {
        if (lastConnected == connected && lastError == error) return
        lastConnected = connected
        lastError = error
        onStatus?.invoke(connected, error)
    }

    companion object {
        private const val TAG = "XpengWatch"
        private const val RETRY_MS = 10_000L
    }
}
