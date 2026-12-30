Imports System.IO
Imports System.Text
Imports Newtonsoft.Json.Linq

Public Class AuroraNbtField
    Public Tag As Byte
    Public Name As String
    Public Value As Object
End Class

Public Class AuroraNbtList
    Public ElementType As Byte = 10
    Public Items As New List(Of Object)
End Class

Public Class AuroraNbtCompound
    Public Fields As New List(Of AuroraNbtField)

    Public Function FindField(name As String) As AuroraNbtField
        For Each f In Fields
            If f.Name = name Then Return f
        Next
        Return Nothing
    End Function

    Public Function GetValue(name As String, Optional defaultValue As Object = Nothing) As Object
        Dim f = FindField(name)
        Return If(f Is Nothing, defaultValue, f.Value)
    End Function

    Public Sub SetField(tag As Byte, name As String, value As Object)
        Dim f = FindField(name)
        If f Is Nothing Then
            Fields.Add(New AuroraNbtField With {.Tag = tag, .Name = name, .Value = value})
        Else
            f.Tag = tag
            f.Value = value
        End If
    End Sub
End Class

''' <summary>
''' 未压缩 NBT 读写与 Minecraft servers.dat 无损合并（保留未知标签与字段顺序，按 IP 去重）。
''' </summary>
Public Module AuroraNbtServers

    Public Function MergeServerList(localPath As String, items As JArray) As Boolean
        If items Is Nothing OrElse items.Count = 0 Then Return False
        Dim rootName As String = ""
        Dim root As AuroraNbtCompound

        If File.Exists(localPath) Then
            Try
                Dim raw As Byte() = File.ReadAllBytes(localPath)
                Using ms As New MemoryStream(raw)
                    Dim tagByte As Integer = ms.ReadByte()
                    If tagByte <> 10 Then Throw New InvalidDataException("根标签不是 Compound")
                    rootName = ReadUtf(ms)
                    root = CType(ReadPayload(10, ms), AuroraNbtCompound)
                End Using
            Catch ex As Exception
                Logger.Warn(ex, "本地 servers.dat 读取失败，将重建服务器列表（原文件备份）")
                Try
                    File.Copy(localPath, localPath & ".corrupt-backup", True)
                Catch
                End Try
                root = New AuroraNbtCompound()
                rootName = ""
            End Try
        Else
            root = New AuroraNbtCompound()
            rootName = ""
        End If

        Dim beforeBytes As Byte() = Serialize(rootName, root)

        Dim serversList As AuroraNbtList = TryCast(root.GetValue("servers"), AuroraNbtList)
        If serversList Is Nothing Then
            serversList = New AuroraNbtList With {.ElementType = 10}
            root.SetField(9, "servers", serversList)
        End If

        Dim byIp As New Dictionary(Of String, AuroraNbtCompound)(StringComparer.OrdinalIgnoreCase)
        For Each obj In serversList.Items
            Dim c = TryCast(obj, AuroraNbtCompound)
            If c Is Nothing Then Continue For
            Dim ip As String = CStr(If(c.GetValue("ip"), "")).Trim()
            If ip <> "" AndAlso Not byIp.ContainsKey(ip) Then byIp(ip) = c
        Next

        For Each token As JToken In items
            Dim item As JObject = TryCast(token, JObject)
            If item Is Nothing Then Continue For
            Dim ip As String = If(item("ip")?.ToString(), "").Trim()
            If ip = "" Then Continue For
            Dim name As String = If(item("name")?.ToString(), "").Trim()
            If name = "" Then name = ip
            Dim iconBase64 As String = If(item("iconBase64")?.ToString(), "").Trim()
            Dim iconTag As Byte = 8
            Try
                If item("iconTag") IsNot Nothing Then iconTag = CByte(item("iconTag").ToObject(Of Integer)())
            Catch
                iconTag = 8
            End Try

            Dim entry As AuroraNbtCompound = Nothing
            byIp.TryGetValue(ip, entry)
            If entry Is Nothing Then
                entry = New AuroraNbtCompound()
                entry.SetField(8, "name", name)
                entry.SetField(8, "ip", ip)
                If iconBase64 <> "" Then SetIconField(entry, iconBase64, iconTag)
                serversList.Items.Add(entry)
                byIp(ip) = entry
            Else
                entry.SetField(8, "name", name)
                If iconBase64 <> "" Then
                    Dim existingIcon = entry.FindField("icon")
                    Dim useTag As Byte = If(existingIcon IsNot Nothing, existingIcon.Tag, iconTag)
                    If useTag <> 8 AndAlso useTag <> 7 Then useTag = iconTag
                    SetIconField(entry, iconBase64, useTag)
                End If
            End If
        Next

        Dim afterBytes As Byte() = Serialize(rootName, root)
        If beforeBytes.SequenceEqual(afterBytes) Then Return False

        Dim dir As String = Path.GetDirectoryName(localPath)
        If dir <> "" AndAlso Not Directory.Exists(dir) Then Directory.CreateDirectory(dir)
        If File.Exists(localPath) AndAlso Not File.Exists(localPath & ".aurora-backup") Then
            Try
                File.Copy(localPath, localPath & ".aurora-backup", False)
            Catch ex As Exception
                Logger.Warn(ex, "备份 servers.dat 失败")
            End Try
        End If
        Dim tmp As String = localPath & ".aurora-tmp"
        File.WriteAllBytes(tmp, afterBytes)
        If File.Exists(localPath) Then File.Delete(localPath)
        File.Move(tmp, localPath)
        Return True
    End Function

    Private Sub SetIconField(entry As AuroraNbtCompound, iconBase64 As String, tag As Byte)
        Try
            If tag = 7 Then
                entry.SetField(7, "icon", Convert.FromBase64String(iconBase64))
            Else
                entry.SetField(8, "icon", iconBase64)
            End If
        Catch ex As Exception
            Logger.Warn(ex, "解析服务器图标失败，跳过图标更新")
        End Try
    End Sub

#Region "NBT 读取"

    Private Function ReadRaw(s As Stream, count As Integer) As Byte()
        If count < 0 Then Throw New InvalidDataException("负长度")
        Dim b(count - 1) As Byte
        Dim off As Integer = 0
        While off < count
            Dim n As Integer = s.Read(b, off, count - off)
            If n <= 0 Then Throw New EndOfStreamException("NBT 数据不完整")
            off += n
        End While
        Return b
    End Function

    Private Function ReadBE(s As Stream, size As Integer) As Byte()
        Dim b As Byte() = ReadRaw(s, size)
        Array.Reverse(b)
        Return b
    End Function

    Private Function ReadUtf(s As Stream) As String
        Dim len As Integer = BitConverter.ToUInt16(ReadBE(s, 2), 0)
        Dim b As Byte() = ReadRaw(s, len)
        Return Encoding.UTF8.GetString(b)
    End Function

    Private Function ReadPayload(tag As Byte, s As Stream) As Object
        Select Case tag
            Case 1
                Dim b As Integer = s.ReadByte()
                If b < 0 Then Throw New EndOfStreamException()
                Return CByte(b)
            Case 2
                Return BitConverter.ToInt16(ReadBE(s, 2), 0)
            Case 3
                Return BitConverter.ToInt32(ReadBE(s, 4), 0)
            Case 4
                Return BitConverter.ToInt64(ReadBE(s, 8), 0)
            Case 5
                Return BitConverter.ToSingle(ReadBE(s, 4), 0)
            Case 6
                Return BitConverter.ToDouble(ReadBE(s, 8), 0)
            Case 7
                Dim n As Integer = BitConverter.ToInt32(ReadBE(s, 4), 0)
                Return ReadRaw(s, n)
            Case 8
                Return ReadUtf(s)
            Case 9
                Dim et As Integer = s.ReadByte()
                If et < 0 Then Throw New EndOfStreamException()
                Dim count As Integer = BitConverter.ToInt32(ReadBE(s, 4), 0)
                If count < 0 OrElse count > 1000000 Then Throw New InvalidDataException("非法列表长度")
                Dim l As New AuroraNbtList With {.ElementType = CByte(et)}
                For i As Integer = 1 To count
                    l.Items.Add(ReadPayload(CByte(et), s))
                Next
                Return l
            Case 10
                Dim c As New AuroraNbtCompound()
                Do
                    Dim ft As Integer = s.ReadByte()
                    If ft <= 0 Then Exit Do
                    Dim nm As String = ReadUtf(s)
                    Dim val As Object = ReadPayload(CByte(ft), s)
                    c.Fields.Add(New AuroraNbtField With {.Tag = CByte(ft), .Name = nm, .Value = val})
                Loop
                Return c
            Case 11
                Dim n As Integer = BitConverter.ToInt32(ReadBE(s, 4), 0)
                If n < 0 OrElse n > 10000000 Then Throw New InvalidDataException("非法整型数组长度")
                Dim arr(n - 1) As Integer
                For i As Integer = 0 To n - 1
                    arr(i) = BitConverter.ToInt32(ReadBE(s, 4), 0)
                Next
                Return arr
            Case 12
                Dim n As Integer = BitConverter.ToInt32(ReadBE(s, 4), 0)
                If n < 0 OrElse n > 10000000 Then Throw New InvalidDataException("非法长整型数组长度")
                Dim arr(n - 1) As Long
                For i As Integer = 0 To n - 1
                    arr(i) = BitConverter.ToInt64(ReadBE(s, 8), 0)
                Next
                Return arr
            Case Else
                Throw New InvalidDataException("未知 NBT 标签：" & tag)
        End Select
    End Function

#End Region

#Region "NBT 写入"

    Private Function Serialize(rootName As String, root As AuroraNbtCompound) As Byte()
        Using ms As New MemoryStream()
            ms.WriteByte(10)
            WriteUtf(ms, rootName)
            WriteCompoundBody(ms, root)
            Return ms.ToArray()
        End Using
    End Function

    Private Sub WriteBE(s As Stream, data As Byte())
        Array.Reverse(data)
        s.Write(data, 0, data.Length)
    End Sub

    Private Sub WriteUtf(s As Stream, value As String)
        Dim b As Byte() = Encoding.UTF8.GetBytes(If(value, ""))
        WriteBE(s, BitConverter.GetBytes(CUShort(b.Length)))
        s.Write(b, 0, b.Length)
    End Sub

    Private Sub WriteCompoundBody(s As Stream, c As AuroraNbtCompound)
        For Each f In c.Fields
            s.WriteByte(f.Tag)
            WriteUtf(s, f.Name)
            WritePayloadBody(f.Tag, f.Value, s)
        Next
        s.WriteByte(0)
    End Sub

    Private Sub WritePayloadBody(tag As Byte, value As Object, s As Stream)
        Select Case tag
            Case 1
                s.WriteByte(CByte(value))
            Case 2
                WriteBE(s, BitConverter.GetBytes(CShort(value)))
            Case 3
                WriteBE(s, BitConverter.GetBytes(CInt(value)))
            Case 4
                WriteBE(s, BitConverter.GetBytes(CLng(value)))
            Case 5
                WriteBE(s, BitConverter.GetBytes(CSng(value)))
            Case 6
                WriteBE(s, BitConverter.GetBytes(CDbl(value)))
            Case 7
                Dim b() As Byte = CType(value, Byte())
                WriteBE(s, BitConverter.GetBytes(b.Length))
                s.Write(b, 0, b.Length)
            Case 8
                WriteUtf(s, CStr(value))
            Case 9
                Dim l As AuroraNbtList = CType(value, AuroraNbtList)
                s.WriteByte(l.ElementType)
                WriteBE(s, BitConverter.GetBytes(l.Items.Count))
                For Each item In l.Items
                    WritePayloadBody(l.ElementType, item, s)
                Next
            Case 10
                WriteCompoundBody(s, CType(value, AuroraNbtCompound))
            Case 11
                Dim arr() As Integer = CType(value, Integer())
                WriteBE(s, BitConverter.GetBytes(arr.Length))
                For Each n In arr
                    WriteBE(s, BitConverter.GetBytes(n))
                Next
            Case 12
                Dim arr() As Long = CType(value, Long())
                WriteBE(s, BitConverter.GetBytes(arr.Length))
                For Each n In arr
                    WriteBE(s, BitConverter.GetBytes(n))
                Next
            Case Else
                Throw New InvalidDataException("写入未知标签：" & tag)
        End Select
    End Sub

#End Region

End Module
