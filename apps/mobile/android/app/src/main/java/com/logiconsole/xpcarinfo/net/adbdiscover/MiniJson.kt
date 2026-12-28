package com.logiconsole.xpcarinfo.net.adbdiscover

/**
 * 极简、零依赖的 JSON 编解码器。
 *
 * 为什么不用 `org.json`：Android `android.jar` 里的 `org.json` 在纯 JVM
 * `testDebugUnitTest` 下是抛 `Stub!` 的占位实现，且本模块不允许新增依赖。
 * 这里只覆盖历史记录存储需要的严格 JSON 子集：对象、数组、字符串（含转义与
 * `\uXXXX`）、数字、布尔、null。
 */
internal object MiniJson {
    class ParseException(message: String) : Exception(message)

    /** 保留数字原始文本，避免 Double 舍入导致精度丢失；由使用方按需精确转换。 */
    data class JsonNumber(val raw: String)

    fun stringify(value: Any?): String {
        val sb = StringBuilder()
        writeValue(sb, value)
        return sb.toString()
    }

    fun parse(text: String): Any? {
        val parser = Parser(text)
        val value = parser.parseValue(0)
        parser.skipWhitespace()
        if (!parser.atEnd()) throw ParseException("JSON 末尾存在多余内容")
        return value
    }

    private fun writeValue(sb: StringBuilder, value: Any?) {
        when (value) {
            null -> sb.append("null")
            is String -> writeString(sb, value)
            is Boolean -> sb.append(if (value) "true" else "false")
            is Int, is Long -> sb.append(value.toString())
            is Double -> {
                require(value.isFinite()) { "JSON 不支持 NaN/Infinity" }
                sb.append(value.toString())
            }
            is JsonNumber -> sb.append(value.raw)
            is Map<*, *> -> {
                sb.append('{')
                var first = true
                for ((k, v) in value) {
                    val key = k as? String ?: error("JSON 对象键必须为字符串")
                    if (!first) sb.append(',')
                    first = false
                    writeString(sb, key)
                    sb.append(':')
                    writeValue(sb, v)
                }
                sb.append('}')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    writeValue(sb, item)
                }
                sb.append(']')
            }
            is Array<*> -> writeValue(sb, value.asIterable())
            else -> writeString(sb, value.toString())
        }
    }

    private fun writeString(sb: StringBuilder, value: String) {
        sb.append('"')
        for (ch in value) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch < ' ') {
                        sb.append("\\u")
                        sb.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    private class Parser(private val text: String) {
        private var pos = 0

        fun atEnd(): Boolean = pos >= text.length

        fun skipWhitespace() {
            while (pos < text.length && text[pos].let { it == ' ' || it == '\n' || it == '\r' || it == '\t' }) {
                pos++
            }
        }

        fun parseValue(depth: Int): Any? {
            if (depth > MAX_DEPTH) throw ParseException("JSON 嵌套过深")
            skipWhitespace()
            if (atEnd()) throw ParseException("JSON 意外结束")
            return when (val ch = text[pos]) {
                '{' -> parseObject(depth)
                '[' -> parseArray(depth)
                '"' -> parseString()
                't' -> parseLiteral("true", true)
                'f' -> parseLiteral("false", false)
                'n' -> parseLiteral("null", null)
                '-', in '0'..'9' -> parseNumber()
                else -> throw ParseException("非法 JSON 字符: $ch")
            }
        }

        private fun parseObject(depth: Int): Map<String, Any?> {
            expect('{')
            val map = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (peek('}')) {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                if (!peek('"')) throw ParseException("对象键必须为字符串")
                val key = parseString()
                skipWhitespace()
                expect(':')
                val value = parseValue(depth + 1)
                map[key] = value
                skipWhitespace()
                if (peek(',')) {
                    pos++
                    continue
                }
                expect('}')
                return map
            }
        }

        private fun parseArray(depth: Int): List<Any?> {
            expect('[')
            val list = ArrayList<Any?>()
            skipWhitespace()
            if (peek(']')) {
                pos++
                return list
            }
            while (true) {
                val value = parseValue(depth + 1)
                list.add(value)
                skipWhitespace()
                if (peek(',')) {
                    pos++
                    continue
                }
                expect(']')
                return list
            }
        }

        private fun parseString(): String {
            expect('"')
            val sb = StringBuilder()
            while (true) {
                if (atEnd()) throw ParseException("字符串未闭合")
                val ch = text[pos++]
                when {
                    ch == '"' -> return sb.toString()
                    ch == '\\' -> {
                        if (atEnd()) throw ParseException("转义序列未结束")
                        when (val esc = text[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > text.length) throw ParseException("\\u 转义长度不足")
                                val hex = text.substring(pos, pos + 4)
                                if (!hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
                                    throw ParseException("\\u 转义非法: $hex")
                                }
                                pos += 4
                                sb.append(hex.toInt(16).toChar())
                            }
                            else -> throw ParseException("未知转义: \\$esc")
                        }
                    }
                    ch < ' ' -> throw ParseException("字符串内存在未转义控制字符")
                    else -> sb.append(ch)
                }
            }
        }

        private fun parseNumber(): Any {
            val start = pos
            if (peek('-')) pos++
            while (pos < text.length && text[pos] in '0'..'9') pos++
            var isFloating = false
            if (peek('.')) {
                isFloating = true
                pos++
                while (pos < text.length && text[pos] in '0'..'9') pos++
            }
            if (pos < text.length && (text[pos] == 'e' || text[pos] == 'E')) {
                isFloating = true
                pos++
                if (pos < text.length && (text[pos] == '+' || text[pos] == '-')) pos++
                while (pos < text.length && text[pos] in '0'..'9') pos++
            }
            val token = text.substring(start, pos)
            if (!NUMBER_REGEX.matches(token)) throw ParseException("非法数字: $token")
            // 一律保留原始文本，交由记录级 BigDecimal 做精确整数校验。
            return JsonNumber(token)
        }

        private fun parseLiteral(literal: String, value: Any?): Any? {
            if (!text.startsWith(literal, pos)) throw ParseException("非法字面量")
            pos += literal.length
            return value
        }

        private fun expect(ch: Char) {
            if (pos >= text.length || text[pos] != ch) throw ParseException("期望 '$ch'")
            pos++
        }

        private fun peek(ch: Char): Boolean = pos < text.length && text[pos] == ch
    }

    private const val MAX_DEPTH = 64
    private val NUMBER_REGEX = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")
}
