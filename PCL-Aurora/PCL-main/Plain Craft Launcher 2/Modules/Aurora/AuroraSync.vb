Imports System.IO
Imports System.Net
Imports System.Net.Http
Imports System.Security.Cryptography
Imports System.Text
Imports System.Text.RegularExpressions
Imports System.Threading
Imports System.Threading.Tasks
Imports Newtonsoft.Json
Imports Newtonsoft.Json.Linq

Public Module AuroraSync

    Private ReadOnly Http As New System.Net.Http.HttpClient() With {.Timeout = TimeSpan.FromMinutes(15)}
    Private CheckBusyFlag As Integer = 0
    Private SyncBusyFlag As Integer = 0
    Private ReadOnly StateLock As New Object

    Private Class RemoteFileInfo
        Public Filename As String
        Public Sha256 As String
        Public Size As Long
        Public Url As String
    End Class

    Private Class KindDiff
        Public Kind As String
        Public SubDir As String
        Public Revision As Integer
        Public AddItems As New List(Of RemoteFileInfo)
        Public AddCount As Integer
        Public UpdateCount As Integer
        Public RemoveCount As Integer
        Public RemoveNames As New List(Of String)
        Public Desired As New Dictionary(Of String, String)(StringComparer.OrdinalIgnoreCase)
        Public BytesToDownload As Long
    End Class

    Private Class BundleSyncTarget
        Public Item As JObject
        Public ForceOverwrite As Boolean
    End Class

    Private Class FullDiff
        Public ModDiff As KindDiff
        Public TextureDiff As KindDiff
        Public GlobalRevision As Long
        Public BundleTargets As New List(Of BundleSyncTarget)
        Public BundleRemoveCount As Integer
        Public BundlesPendingBytes As Long
        Public ServersPending As Boolean = False
        Public ServersCount As Integer = 0

        Public Function HasChanges() As Boolean
            Return ModDiff.AddItems.Count > 0 OrElse ModDiff.RemoveNames.Count > 0 OrElse
                   TextureDiff.AddItems.Count > 0 OrElse TextureDiff.RemoveNames.Count > 0 OrElse
                   BundleTargets.Count > 0 OrElse BundleRemoveCount > 0 OrElse ServersPending
        End Function

        Public Function SummaryText() As String
            Dim lines As New List(Of String)
            Dim m As String = FormatKindSummary("Mod", ModDiff)
            Dim t As String = FormatKindSummary("材质", TextureDiff)
            If m <> "" Then lines.Add(m)
            If t <> "" Then lines.Add(t)
            If BundleTargets.Count > 0 OrElse BundleRemoveCount > 0 Then
                Dim bp As New List(Of String)
                If BundleTargets.Count > 0 Then bp.Add("安装/更新 " & BundleTargets.Count & " 个分卷")
                If BundleRemoveCount > 0 Then bp.Add("清理 " & BundleRemoveCount & " 个旧分卷")
                lines.Add("材质与基础分卷：" & String.Join("、", bp))
            End If
            If ServersPending Then lines.Add("服务器列表：合并同步 " & ServersCount & " 个服务器（保留你自己的服务器）")
            If lines.Count = 0 Then Return "Mod 与材质均已是最新。"
            Dim bytes As Long = ModDiff.BytesToDownload + TextureDiff.BytesToDownload + BundlesPendingBytes
            If bytes > 0 Then lines.Add("需下载 " & FormatSize(bytes))
            Return String.Join(vbCrLf, lines)
        End Function

        Public Function ContentKey() As String
            Dim raw As New StringBuilder()
            raw.Append(GlobalRevision).Append("|")
            AppendMapKey(raw, ModDiff.Desired)
            raw.Append("|")
            AppendMapKey(raw, TextureDiff.Desired)
            raw.Append("|").Append(RemovalKey(ModDiff)).Append("|").Append(RemovalKey(TextureDiff))
            raw.Append("|B:")
            For Each bt In BundleTargets
                raw.Append(bt.Item("key").ToString()).Append("=").Append(bt.Item("sha256").ToString()).Append(";")
            Next
            raw.Append("BR:").Append(BundleRemoveCount).Append("|SR:").Append(If(ServersPending, ServersCount.ToString(), "-"))
            Using sha As SHA256 = SHA256.Create()
                Dim b() As Byte = sha.ComputeHash(Encoding.UTF8.GetBytes(raw.ToString()))
                Return BitConverter.ToString(b).Replace("-", "").Substring(0, 16).ToLowerInvariant()
            End Using
        End Function
    End Class

    Private Sub AppendMapKey(sb As StringBuilder, map As Dictionary(Of String, String))
        Dim keys As New List(Of String)(map.Keys)
        keys.Sort(StringComparer.OrdinalIgnoreCase)
        For Each k In keys
            sb.Append(k.ToLowerInvariant()).Append("=").Append(map(k)).Append(";")
        Next
    End Sub

    Private Function RemovalKey(diff As KindDiff) As String
        Dim l As New List(Of String)(diff.RemoveNames)
        l.Sort(StringComparer.OrdinalIgnoreCase)
        Return String.Join(",", l)
    End Function

    Private Function FormatKindSummary(label As String, diff As KindDiff) As String
        Dim parts As New List(Of String)
        If diff.AddCount > 0 Then parts.Add("新增 " & diff.AddCount)
        If diff.UpdateCount > 0 Then parts.Add("更新 " & diff.UpdateCount)
        If diff.RemoveCount > 0 Then parts.Add("移除 " & diff.RemoveCount)
        If parts.Count = 0 Then Return ""
        Return label & "：" & String.Join("、", parts)
    End Function

    Public Function FormatSize(bytes As Long) As String
        If bytes < 1024 Then Return bytes & " B"
        If bytes < 1048576 Then Return (bytes / 1024.0).ToString("0.0") & " KB"
        Return (bytes / 1048576.0).ToString("0.0") & " MB"
    End Function

    Public Function GetServerUrl() As String
        Return NormalizeServerUrl(Settings.Get(Of String)("AuroraServerUrl"))
    End Function

    Public Function NormalizeServerUrl(raw As String) As String
        Dim s As String = If(raw, "").Trim()
        If s = "" Then s = "http://127.0.0.1:8787"
        s = s.TrimEnd("/"c)
        If s.ToLowerInvariant().EndsWith("/admin") Then s = s.Substring(0, s.Length - 6).TrimEnd("/"c)
        If Not s.StartsWith("http://", StringComparison.OrdinalIgnoreCase) AndAlso Not s.StartsWith("https://", StringComparison.OrdinalIgnoreCase) Then
            s = "http://" & s
        End If
        Return s
    End Function

    Public Function GetTargetGameDir() As String
        Try
            If McInstanceSelected IsNot Nothing AndAlso Not String.IsNullOrWhiteSpace(McInstanceSelected.PathIndie) Then
                Return PathUtils.AddSlashSuffix(McInstanceSelected.PathIndie)
            End If
        Catch ex As Exception
        End Try
        Return GetPackRootDir()
    End Function

    ''' <summary>.minecraft 根目录（整合包 versions/config/resourcepacks/servers.dat 的基准目录）。</summary>
    Public Function GetPackRootDir() As String
        Try
            If Not String.IsNullOrWhiteSpace(McFolderSelected) Then Return PathUtils.AddSlashSuffix(McFolderSelected)
        Catch ex As Exception
        End Try
        Return PathUtils.AddSlashSuffix(Paths.Base & ".minecraft\")
    End Function

    Private Function StateFilePath(rootDir As String) As String
        Return Path.Combine(rootDir, "PCL", "aurora-sync.json")
    End Function

    Private Function LoadState(rootDir As String) As JObject
        Try
            Dim p As String = StateFilePath(rootDir)
            If File.Exists(p) Then
                Dim j As JObject = JObject.Parse(File.ReadAllText(p, Encoding.UTF8))
                If j IsNot Nothing Then Return j
            End If
        Catch ex As Exception
            Logger.Warn(ex, "读取本地同步状态失败，将按首次同步处理")
        End Try
        Return New JObject()
    End Function

    Private Sub WriteStateJson(rootDir As String, root As JObject)
        SyncLock StateLock
            Dim statePath As String = StateFilePath(rootDir)
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(statePath))
            Dim tmp As String = statePath & ".tmp"
            File.WriteAllText(tmp, root.ToString(Formatting.None), New UTF8Encoding(False))
            If File.Exists(statePath) Then File.Delete(statePath)
            File.Move(tmp, statePath)
        End SyncLock
    End Sub

    Private Function GetSavedFilesMap(state As JObject, kind As String) As Dictionary(Of String, String)
        Dim map As New Dictionary(Of String, String)(StringComparer.OrdinalIgnoreCase)
        Try
            Dim files As JObject = TryCast(state(kind)?("files"), JObject)
            If files IsNot Nothing Then
                For Each prop In files.Properties()
                    map(prop.Name) = prop.Value.ToString().ToLowerInvariant()
                Next
            End If
        Catch ex As Exception
        End Try
        Return map
    End Function

    Private Function FileSha256(path As String) As String
        Using sha As SHA256 = SHA256.Create()
        Using fs As New FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read)
            Dim hash() As Byte = sha.ComputeHash(fs)
            Dim sb As New StringBuilder(hash.Length * 2)
            For Each b As Byte In hash
                sb.Append(b.ToString("x2"))
            Next
            Return sb.ToString()
        End Using
        End Using
    End Function

    Private Function ParseRemoteFiles(kindObj As JObject) As List(Of RemoteFileInfo)
        Dim list As New List(Of RemoteFileInfo)
        Dim arr As JArray = TryCast(kindObj?("files"), JArray)
        If arr Is Nothing Then Return list
        For Each token As JToken In arr
            Dim item As JObject = TryCast(token, JObject)
            If item Is Nothing Then Continue For
            Dim name As String = If(item("filename")?.ToString(), "")
            If Not IsSafeFileName(name) Then Continue For
            list.Add(New RemoteFileInfo With {
                .Filename = name,
                .Sha256 = If(item("sha256")?.ToString(), "").ToLowerInvariant(),
                .Size = If(item("size") Is Nothing, 0L, item("size").ToObject(Of Long)()),
                .Url = If(item("url")?.ToString(), "")
            })
        Next
        Return list
    End Function

    Private Function IsSafeFileName(name As String) As Boolean
        If String.IsNullOrWhiteSpace(name) Then Return False
        If name = "." OrElse name = ".." Then Return False
        If name.Contains("/"c) OrElse name.Contains("\"c) OrElse name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 Then Return False
        Return String.Equals(Path.GetFileName(name), name, StringComparison.Ordinal)
    End Function

    ''' <summary>校验 zip 内或跟踪记录里的相对路径，防目录穿越与绝对路径。</summary>
    Public Function IsSafeRelativePath(relPath As String) As Boolean
        If String.IsNullOrWhiteSpace(relPath) Then Return False
        Dim p As String = relPath.Replace("\"c, "/"c)
        If p.StartsWith("/"c) OrElse p.Contains(":"c) Then Return False
        For Each seg In p.Split("/"c)
            If seg = "" OrElse seg = "." OrElse seg = ".." Then Return False
        Next
        Return True
    End Function

    Private Function SafeFullPath(rootDir As String, relPath As String) As String
        If Not IsSafeRelativePath(relPath) Then Throw New Exception("不安全的相对路径：" & relPath)
        Dim fullRoot As String = Path.GetFullPath(rootDir)
        Dim fullTarget As String = Path.GetFullPath(Path.Combine(fullRoot, relPath.Replace("/"c, Path.DirectorySeparatorChar)))
        Dim prefix As String = If(fullRoot.EndsWith(Path.DirectorySeparatorChar), fullRoot, fullRoot & Path.DirectorySeparatorChar)
        If Not fullTarget.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) Then
            Throw New Exception("路径越界被拒绝：" & relPath)
        End If
        Return fullTarget
    End Function

    Private Function ComputeKindDiff(kind As String, subDir As String, kindObj As JObject, state As JObject, gameDir As String, deepHash As Boolean) As KindDiff
        Dim diff As New KindDiff With {
            .Kind = kind,
            .SubDir = subDir,
            .Revision = If(kindObj?("revision") Is Nothing, 0, kindObj("revision").ToObject(Of Integer)())
        }
        Dim saved = GetSavedFilesMap(state, kind)
        Dim targetDir As String = Path.Combine(gameDir, subDir)
        Dim files = ParseRemoteFiles(kindObj)
        Dim desiredNames As New HashSet(Of String)(StringComparer.OrdinalIgnoreCase)

        For Each f In files
            desiredNames.Add(f.Filename)
            diff.Desired(f.Filename) = f.Sha256
            Dim localPath As String = Path.Combine(targetDir, f.Filename)
            Dim localHash As String = Nothing
            If File.Exists(localPath) Then
                Dim fi As New FileInfo(localPath)
                If fi.Length = f.Size Then
                    If saved.ContainsKey(f.Filename) AndAlso String.Equals(saved(f.Filename), f.Sha256, StringComparison.OrdinalIgnoreCase) Then
                        Continue For
                    End If
                    If deepHash Then
                        Try
                            localHash = FileSha256(localPath)
                        Catch ex As Exception
                            localHash = Nothing
                        End Try
                        If String.Equals(localHash, f.Sha256, StringComparison.OrdinalIgnoreCase) Then
                            diff.Desired(f.Filename) = f.Sha256
                            Continue For
                        End If
                    End If
                End If
            End If
            diff.AddItems.Add(f)
            diff.BytesToDownload += Math.Max(0L, f.Size)
            If saved.ContainsKey(f.Filename) OrElse File.Exists(localPath) Then
                diff.UpdateCount += 1
            Else
                diff.AddCount += 1
            End If
        Next

        For Each oldName In saved.Keys
            If Not desiredNames.Contains(oldName) Then
                If IsSafeFileName(oldName) Then diff.RemoveNames.Add(oldName)
            End If
        Next
        diff.RemoveCount = diff.RemoveNames.Count
        Return diff
    End Function

    Private Function BuildFullDiff(manifestData As JObject) As FullDiff
        Dim rootDir As String = GetPackRootDir()
        Dim gameDir As String = GetTargetGameDir()
        Dim state As JObject = LoadState(rootDir)
        Dim modObj As JObject = TryCast(manifestData("mod"), JObject)
        Dim texObj As JObject = TryCast(manifestData("texture"), JObject)
        Dim diff As New FullDiff With {.GlobalRevision = If(manifestData("globalRevision") Is Nothing, 0L, manifestData("globalRevision").ToObject(Of Long)())}
        diff.ModDiff = ComputeKindDiff("mod", "mods", If(modObj, New JObject()), state, gameDir, True)
        diff.TextureDiff = ComputeKindDiff("texture", "resourcepacks", If(texObj, New JObject()), state, rootDir, True)

        ' Extended bundles: compare published revision, per-key sha256 and tracked file existence (no heavy hashing).
        Dim bObj As JObject = TryCast(manifestData("bundles"), JObject)
        Dim bItems As JArray = TryCast(bObj?("items"), JArray)
        If bItems Is Nothing Then bItems = New JArray()
        Dim bRev As Integer = If(bObj?("revision") Is Nothing, 0, bObj("revision").ToObject(Of Integer)())
        Dim savedBundles As JObject = TryCast(state("bundles"), JObject)
        Dim stateBundlesRev As Integer = If(state("bundlesRevision") Is Nothing, 0, state("bundlesRevision").ToObject(Of Integer)())
        Dim desiredKeys As New HashSet(Of String)(StringComparer.Ordinal)

        If bItems.Count > 0 OrElse (savedBundles IsNot Nothing AndAlso savedBundles.Count > 0) Then
            For Each token As JToken In bItems
                Dim item As JObject = TryCast(token, JObject)
                If item Is Nothing Then Continue For
                Dim key As String = If(item("key")?.ToString(), "")
                If key = "" Then Continue For
                desiredKeys.Add(key)
                Dim sha As String = If(item("sha256")?.ToString(), "").ToLowerInvariant()
                Dim targetDir As String = If(item("targetDir")?.ToString(), ".")
                Dim forceOverwrite As Boolean = False
                Dim needSync As Boolean = False

                Dim savedItem As JObject = If(savedBundles Is Nothing, Nothing, TryCast(savedBundles(key), JObject))
                Dim savedSha As String = If(savedItem?("sha256")?.ToString(), "")
                If savedItem Is Nothing OrElse Not savedSha.Equals(sha, StringComparison.OrdinalIgnoreCase) Then
                    needSync = True
                    forceOverwrite = True
                Else
                    Dim filesArr As JArray = TryCast(savedItem("files"), JArray)
                    If filesArr Is Nothing Then
                        needSync = True
                        forceOverwrite = True
                    Else
                        Dim missing As Integer = 0
                        For Each ft As JToken In filesArr
                            Dim rel As String = ft.ToString()
                            If IsSafeRelativePath(rel) AndAlso Not File.Exists(Path.Combine(rootDir, rel.Replace("/"c, Path.DirectorySeparatorChar))) Then
                                missing += 1
                                If missing >= 1 Then Exit For
                            End If
                        Next
                        If missing > 0 Then needSync = True
                    End If
                    ' 若服务端整体分卷 revision 变了但此 key sha 未变且文件齐全，无需重下该分卷。
                    If needSync Then
                        If savedItem("targetDir")?.ToString() <> targetDir Then forceOverwrite = True
                    End If
                End If

                If needSync Then
                    diff.BundleTargets.Add(New BundleSyncTarget With {.Item = item, .ForceOverwrite = forceOverwrite})
                    diff.BundlesPendingBytes += If(item("size") Is Nothing, 0L, item("size").ToObject(Of Long)())
                End If
            Next

            If savedBundles IsNot Nothing Then
                For Each prop In savedBundles.Properties()
                    If Not desiredKeys.Contains(prop.Name) Then diff.BundleRemoveCount += 1
                Next
            End If
            ' 若服务端分卷快照为空且本地也没有已同步分卷，则不报变更
        End If

        ' Servers: compare published servers revision with last merged revision.
        Dim sObj As JObject = TryCast(manifestData("servers"), JObject)
        Dim sRev As Integer = If(sObj?("revision") Is Nothing, 0, sObj("revision").ToObject(Of Integer)())
        Dim stateServersRev As Integer = If(state("serversRevision") Is Nothing, 0, state("serversRevision").ToObject(Of Integer)())
        If sRev > 0 AndAlso sRev <> stateServersRev Then
            diff.ServersPending = True
            Dim sItems As JArray = TryCast(sObj?("items"), JArray)
            diff.ServersCount = If(sItems Is Nothing, 0, sItems.Count)
        End If
        Return diff
    End Function

    Private Sub CheckHttpOk(resp As HttpResponseMessage, actionName As String)
        If resp IsNot Nothing AndAlso resp.IsSuccessStatusCode Then Return
        Dim code As Integer = If(resp Is Nothing, 0, CInt(resp.StatusCode))
        Throw New Exception(actionName & "失败（HTTP " & code & "）")
    End Sub

    Private Function HttpGetString(url As String, timeoutMs As Integer) As String
        Using cts As New CancellationTokenSource(timeoutMs)
        Using resp As HttpResponseMessage = Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cts.Token).GetAwaiter().GetResult()
            CheckHttpOk(resp, "连接后台")
            Return resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        End Using
        End Using
    End Function

    Public Function FetchManifestData(Optional timeoutMs As Integer = 9000) As JObject
        Dim baseUrl As String = GetServerUrl()
        Dim json As String = HttpGetString(baseUrl & "/api/sync/v1/manifest", timeoutMs)
        Dim root As JObject = JObject.Parse(json)
        Dim data As JObject = TryCast(root("data"), JObject)
        If data Is Nothing Then Throw New Exception("后台返回的更新清单格式不正确。")
        Return data
    End Function

    Public Function FetchAnnouncements() As JArray
        Dim baseUrl As String = GetServerUrl()
        Dim json As String = HttpGetString(baseUrl & "/api/sync/v1/announcements?channel=stable", 10000)
        Dim root As JObject = JObject.Parse(json)
        Dim data As JObject = TryCast(root("data"), JObject)
        Dim items As JArray = TryCast(data?("items"), JArray)
        Return If(items, New JArray())
    End Function

    Public Function HtmlToPlainText(html As String) As String
        If String.IsNullOrEmpty(html) Then Return ""
        Dim s As String = Regex.Replace(html, "<\s*br\s*/?\s*>", vbLf, RegexOptions.IgnoreCase)
        s = Regex.Replace(s, "</\s*(p|div|li|h[1-6]|ul|ol|blockquote|tr)\s*>", vbLf, RegexOptions.IgnoreCase)
        s = Regex.Replace(s, "<[^>]+>", "")
        s = WebUtility.HtmlDecode(s)
        s = s.Replace(vbCrLf, vbLf).Replace(vbCr, vbLf)
        Do While s.Contains(vbLf & vbLf & vbLf)
            s = s.Replace(vbLf & vbLf & vbLf, vbLf & vbLf)
        Loop
        Return s.Trim()
    End Function

    Private Function FriendlyError(ex As Exception) As String
        If ex Is Nothing Then Return "未知错误"
        Dim m As String = ex.Message
        If ex.InnerException IsNot Nothing AndAlso (m.Contains("操作超时") OrElse m.Contains("timed out") OrElse m.Contains("连接") OrElse m.Contains("refused")) Then
            m = ex.Message & "（请检查网络或后台地址）"
        End If
        If m.Contains("TaskCanceled") OrElse m.Contains("已取消") Then Return "连接后台超时，请检查服务器地址是否正确、后台是否已启动。"
        Return m
    End Function

    Public Sub SaveAndTestServer(urlText As String)
        Dim normalized As String = NormalizeServerUrl(urlText)
        Settings.Set("AuroraServerUrl", normalized)
        Task.Run(Sub()
                     Try
                         Dim json As String = HttpGetString(normalized & "/api/sync/v1/manifest", 10000)
                         Dim root As JObject = JObject.Parse(json)
                         Dim data As JObject = TryCast(root("data"), JObject)
                         If data Is Nothing Then Throw New Exception("返回数据不是有效的后台同步接口。")
                         Dim modRev As Integer = If(data("mod")?("revision") Is Nothing, 0, data("mod")("revision").ToObject(Of Integer)())
                         Dim texRev As Integer = If(data("texture")?("revision") Is Nothing, 0, data("texture")("revision").ToObject(Of Integer)())
                         Dim bObj As JObject = TryCast(data("bundles"), JObject)
                         Dim bRev As Integer = If(bObj?("revision") Is Nothing, 0, bObj("revision").ToObject(Of Integer)())
                         Dim msg As String = "连接成功！后台 Mod 版本 r" & modRev & "，材质版本 r" & texRev & "，基础分卷版本 r" & bRev & "。地址已保存。"
                         RunInUi(Sub()
                                     FrmAuroraSetupRight?.SetServerStatus(msg, True)
                                     Hint("后台连接成功", HintType.Green)
                                 End Sub)
                     Catch ex As Exception
                         Dim msg As String = "连接失败：" & FriendlyError(ex)
                         RunInUi(Sub() FrmAuroraSetupRight?.SetServerStatus(msg, False))
                     End Try
                 End Sub)
    End Sub

    Public Sub ManualCheck()
        If Interlocked.CompareExchange(CheckBusyFlag, 1, 0) <> 0 Then
            Hint("正在检查更新，请稍候…", HintType.Blue)
            Return
        End If
        Hint("正在检查 Mod 与材质更新…", HintType.Blue)
        Task.Run(Sub()
                     Try
                         Dim manifest As JObject = FetchManifestData(12000)
                         Dim diff As FullDiff = BuildFullDiff(manifest)
                         RunInUi(Sub()
                                     If diff.HasChanges() Then
                                         FrmMain?.ShowAuroraUpdatePrompt(diff.SummaryText(), diff.ContentKey(), True)
                                         Hint("检测到新内容，可点击右下角的「立即更新」一键同步。", HintType.Green)
                                     Else
                                         FrmMain?.HideAuroraUpdatePrompt(False)
                                         Hint("已是最新：Mod、材质与服务器列表都已同步。", HintType.Green)
                                     End If
                                     FrmAuroraSetupRight?.RefreshSyncStatusText()
                                 End Sub)
                     Catch ex As Exception
                         Logger.Warn(ex, "手动检查更新失败")
                         RunInUi(Sub() Hint("检查更新失败：" & FriendlyError(ex), HintType.Red))
                     Finally
                         Interlocked.Exchange(CheckBusyFlag, 0)
                     End Try
                 End Sub)
    End Sub

    Public Sub BackgroundCheck(delayMs As Integer, forcePrompt As Boolean)
        If Not forcePrompt AndAlso Not Settings.Get(Of Boolean)("AuroraAutoCheck") Then Return
        If Interlocked.CompareExchange(CheckBusyFlag, 1, 0) <> 0 Then Return
        Task.Run(Sub()
                     Try
                         If delayMs > 0 Then Thread.Sleep(delayMs)
                         Dim manifest As JObject = FetchManifestData(8000)
                         Dim diff As FullDiff = BuildFullDiff(manifest)
                         RunInUi(Sub()
                                     Try
                                         If FrmMain IsNot Nothing Then FrmMain.UpdateAuroraPromptFromCheck(diff.HasChanges(), diff.SummaryText(), diff.ContentKey(), forcePrompt)
                                         FrmAuroraSetupRight?.RefreshSyncStatusText()
                                     Catch ex As Exception
                                     End Try
                                 End Sub)
                     Catch ex As Exception
                         Logger.Warn(ex, "后台检查更新未成功（不影响正常启动）")
                     Finally
                         Interlocked.Exchange(CheckBusyFlag, 0)
                     End Try
                 End Sub)
    End Sub

    Public Sub SyncAllNow()
        If Interlocked.CompareExchange(SyncBusyFlag, 1, 0) <> 0 Then
            Hint("正在同步中，请稍候…", HintType.Blue)
            Return
        End If
        Task.Run(Sub()
                     Try
                         RunInUi(Sub() FrmMain?.SetAuroraUpdateBusy(True, "正在连接后台获取更新清单…"))
                         Dim manifest As JObject = FetchManifestData(20000)
                         Dim baseUrl As String = GetServerUrl()
                         Dim gameDir As String = GetTargetGameDir()
                         Dim rootDir As String = GetPackRootDir()
                         Dim state As JObject = LoadState(rootDir)
                         Dim errors As New List(Of String)

                         Dim modDone As Integer = SyncKindFiles(baseUrl, gameDir, "mod", "mods", TryCast(manifest("mod"), JObject), state, errors)
                         Dim texDone As Integer = SyncKindFiles(baseUrl, rootDir, "texture", "resourcepacks", TryCast(manifest("texture"), JObject), state, errors)
                         Dim bundleDone As Integer = SyncBundles(baseUrl, rootDir, TryCast(manifest("bundles"), JObject), state, errors)
                         Dim serversDone As Boolean = SyncServers(rootDir, TryCast(manifest("servers"), JObject), state, errors)

                         WriteStateJson(rootDir, state)

                         Dim failedCount As Integer = errors.Count
                         Dim firstError As String = If(failedCount > 0, errors(0), "")
                         Dim totalUnits As Integer = modDone + texDone + bundleDone
                         If serversDone Then totalUnits += 1

                         RunInUi(Sub()
                                     If failedCount = 0 Then
                                         FrmMain?.SetAuroraUpdateBusy(False, "")
                                         FrmMain?.HideAuroraUpdatePrompt(False)
                                         Dim msg As String = If(totalUnits > 0, "更新完成！已同步 Mod、材质与服务器列表（" & totalUnits & " 项变更）。", "Mod、材质与服务器列表已是最新。")
                                         FrmAuroraSetupRight?.SetSyncResult(msg, True)
                                         FrmAuroraSetupRight?.RefreshSyncStatusText()
                                         Hint(msg, HintType.Green)
                                         ' 新安装/更新了版本目录后自动重扫并选中乱恒永世
                                         FrmLaunchLeft?.RescanVersionsAfterSync()
                                     Else
                                         FrmAuroraSetupRight?.SetSyncResult("部分文件同步失败：" & firstError, False)
                                         FrmMain?.ShowAuroraUpdateRetry("有 " & failedCount & " 项同步失败：" & firstError)
                                         Hint("同步未完成：" & firstError, HintType.Red)
                                         FrmLaunchLeft?.RescanVersionsAfterSync()
                                     End If
                                 End Sub)
                     Catch ex As Exception
                         Logger.Error(ex, "同步 Mod/材质/基础分卷 失败")
                         Dim msg As String = FriendlyError(ex)
                         RunInUi(Sub()
                                     FrmAuroraSetupRight?.SetSyncResult("同步失败：" & msg, False)
                                     FrmMain?.ShowAuroraUpdateRetry("同步失败：" & msg)
                                     Hint("同步失败：" & msg, HintType.Red)
                                 End Sub)
                     Finally
                         Interlocked.Exchange(SyncBusyFlag, 0)
                     End Try
                 End Sub)
    End Sub

    Private Function ResolveBlobUrl(baseUrl As String, relUrl As String) As String
        If relUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase) OrElse relUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase) Then Return relUrl
        Return baseUrl & (If(relUrl.StartsWith("/", StringComparison.Ordinal), "", "/") & relUrl)
    End Function

    Private Sub DownloadVerified(url As String, destPath As String, expectedSha As String, Optional progressLabel As String = "")
        Dim dir As String = Path.GetDirectoryName(destPath)
        If dir <> "" AndAlso Not Directory.Exists(dir) Then Directory.CreateDirectory(dir)
        Dim tmp As String = destPath & ".download"
        If File.Exists(tmp) Then File.Delete(tmp)
        Try
            Using cts As New CancellationTokenSource(TimeSpan.FromMinutes(20))
            Using resp As HttpResponseMessage = Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cts.Token).GetAwaiter().GetResult()
                CheckHttpOk(resp, "下载文件")
                Dim totalLen As Long = If(resp.Content.Headers.ContentLength.HasValue, resp.Content.Headers.ContentLength.Value, 0L)
                Using input As Stream = resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                Using output As New FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None)
                    Dim buffer(131071) As Byte
                    Dim readCount As Long = 0L
                    Dim lastTick As Long = 0
                    Do
                        Dim n As Integer = input.Read(buffer, 0, buffer.Length)
                        If n <= 0 Then Exit Do
                        output.Write(buffer, 0, n)
                        readCount += n
                        Dim nowTick As Long = Environment.TickCount
                        If progressLabel <> "" AndAlso nowTick - lastTick > 350 Then
                            lastTick = nowTick
                            Dim msg As String
                            If totalLen > 0 Then
                                Dim pct As Integer = CInt(Math.Min(100, Math.Floor(readCount * 100.0 / totalLen)))
                                msg = progressLabel & "（" & pct & "% · " & FormatSize(readCount) & " / " & FormatSize(totalLen) & "）"
                            Else
                                msg = progressLabel & "（已下载 " & FormatSize(readCount) & "）"
                            End If
                            RunInUi(Sub() FrmMain?.SetAuroraUpdateProgressText(msg))
                        End If
                    Loop
                End Using
                End Using
            End Using
            End Using
            Dim actualSha As String = FileSha256(tmp)
            If expectedSha <> "" AndAlso Not actualSha.Equals(expectedSha, StringComparison.OrdinalIgnoreCase) Then
                Throw New Exception("文件 SHA-256 校验不一致")
            End If
            If File.Exists(destPath) Then File.Delete(destPath)
            File.Move(tmp, destPath)
        Catch ex As Exception
            Try
                If File.Exists(tmp) Then File.Delete(tmp)
            Catch
            End Try
            Throw
        End Try
    End Sub

    Private Function SyncKindFiles(baseUrl As String, gameDir As String, kind As String, subDir As String, kindObj As JObject, state As JObject, errors As List(Of String)) As Integer
        If kindObj Is Nothing Then kindObj = New JObject()
        Dim diff As KindDiff = ComputeKindDiff(kind, subDir, kindObj, state, gameDir, True)
        Dim targetDir As String = Path.Combine(gameDir, subDir)
        If diff.AddItems.Count > 0 OrElse diff.RemoveNames.Count > 0 Then Directory.CreateDirectory(targetDir)
        Dim changed As Integer = 0

        Dim total As Integer = diff.AddItems.Count
        Dim index As Integer = 0
        For Each item In diff.AddItems
            index += 1
            Dim currentIndex As Integer = index
            Dim label As String = If(kind = "mod", "Mod", "材质")
            RunInUi(Sub() FrmMain?.SetAuroraUpdateProgressText("正在下载" & label & " " & currentIndex & "/" & total & "：" & item.Filename))
            Dim dest As String = Path.Combine(targetDir, item.Filename)
            Dim tmp As String = dest & ".aurora-download"
            Try
                DownloadVerified(ResolveBlobUrl(baseUrl, item.Url), dest, item.Sha256, "")
                changed += 1
            Catch ex As Exception
                Try
                    If File.Exists(tmp) Then File.Delete(tmp)
                Catch
                End Try
                errors.Add(item.Filename & "（" & FriendlyError(ex) & "）")
            End Try
        Next

        For Each oldName In diff.RemoveNames
            Try
                Dim oldPath As String = Path.Combine(targetDir, oldName)
                If File.Exists(oldPath) Then
                    File.Delete(oldPath)
                    changed += 1
                End If
            Catch ex As Exception
                Logger.Warn(ex, "删除已下架的同步文件失败（可能被游戏占用）：" & oldName)
            End Try
        Next

        Dim committed As New Dictionary(Of String, String)(StringComparer.OrdinalIgnoreCase)
        For Each kv In diff.Desired
            Dim p As String = Path.Combine(targetDir, kv.Key)
            If File.Exists(p) Then
                Try
                    If FileSha256(p).Equals(kv.Value, StringComparison.OrdinalIgnoreCase) Then committed(kv.Key) = kv.Value
                Catch ex As Exception
                End Try
            End If
        Next
        Dim filesObj As New JObject()
        For Each kv In committed
            filesObj(kv.Key) = kv.Value
        Next
        state(kind) = New JObject From {
            {"revision", diff.Revision},
            {"files", filesObj}
        }
        Return changed
    End Function

    Private Function SyncBundles(baseUrl As String, rootDir As String, bObj As JObject, state As JObject, errors As List(Of String)) As Integer
        Dim items As JArray = If(bObj Is Nothing, Nothing, TryCast(bObj("items"), JArray))
        If items Is Nothing Then items = New JArray()
        Dim bRev As Integer = If(bObj Is Nothing OrElse bObj("revision") Is Nothing, 0, bObj("revision").ToObject(Of Integer)())
        Dim oldBundles As JObject = TryCast(state("bundles"), JObject)
        If oldBundles Is Nothing Then oldBundles = New JObject()
        Dim newBundles As New JObject()

        Dim cacheDir As String = Path.Combine(rootDir, "PCL", "bundle-cache")
        Dim changedBundles As Integer = 0

        ' 先处理需要下载/安装的分卷
        Dim toProcess As New List(Of BundleSyncTarget)
        For Each token As JToken In items
            Dim item As JObject = TryCast(token, JObject)
            If item Is Nothing Then Continue For
            Dim key As String = If(item("key")?.ToString(), "")
            If key = "" Then Continue For
            Dim sha As String = If(item("sha256")?.ToString(), "").ToLowerInvariant()
            Dim targetDir As String = If(item("targetDir")?.ToString(), ".")
            Dim savedItem As JObject = TryCast(oldBundles(key), JObject)
            Dim savedSha As String = If(savedItem?("sha256")?.ToString(), "")
            Dim need As Boolean = False
            Dim forceOw As Boolean = False

            If savedItem Is Nothing OrElse Not savedSha.Equals(sha, StringComparison.OrdinalIgnoreCase) OrElse savedItem("targetDir")?.ToString() <> targetDir Then
                need = True
                forceOw = True
            Else
                Dim filesArr As JArray = TryCast(savedItem("files"), JArray)
                If filesArr Is Nothing Then
                    need = True
                    forceOw = True
                Else
                    For Each ft As JToken In filesArr
                        Dim rel As String = ft.ToString()
                        If IsSafeRelativePath(rel) AndAlso Not File.Exists(Path.Combine(rootDir, rel.Replace("/"c, Path.DirectorySeparatorChar))) Then
                            need = True
                            Exit For
                        End If
                    Next
                End If
            End If

            If need Then
                toProcess.Add(New BundleSyncTarget With {.Item = item, .ForceOverwrite = forceOw})
            Else
                newBundles(key) = savedItem.DeepClone()
            End If
        Next

        Dim bundleIndex As Integer = 0
        For Each target In toProcess
            bundleIndex += 1
            Dim item As JObject = target.Item
            Dim key As String = item("key").ToString()
            Dim title As String = If(item("title")?.ToString(), key)
            Dim sha As String = If(item("sha256")?.ToString(), "").ToLowerInvariant()
            Dim targetDir As String = If(item("targetDir")?.ToString(), ".")
            If targetDir <> "." AndAlso Not IsSafeRelativePath(targetDir) Then
                errors.Add(title & "：目标子目录不合法")
                Continue For
            End If

            Try
                Dim cacheZip As String = Path.Combine(cacheDir, key & "-" & sha.Substring(0, Math.Min(12, sha.Length)) & ".zip")
                If File.Exists(cacheZip) AndAlso Not FileSha256(cacheZip).Equals(sha, StringComparison.OrdinalIgnoreCase) Then
                    File.Delete(cacheZip)
                End If
                If Not File.Exists(cacheZip) Then
                    Dim label As String = "正在下载分卷 " & bundleIndex & "/" & toProcess.Count & "：" & title
                    DownloadVerified(ResolveBlobUrl(baseUrl, item("url").ToString()), cacheZip, sha, label)
                End If

                Dim installedList As New List(Of String)
                Dim archiveRoot As String = Path.GetFullPath(rootDir)
                Dim prefixPath As String = If(targetDir = ".", "", targetDir.Trim("/"c) & "/")
                RunInUi(Sub() FrmMain?.SetAuroraUpdateProgressText("正在解压 " & title & "（读取分卷目录…）"))

                Using archive As System.IO.Compression.ZipArchive = System.IO.Compression.ZipFile.Open(cacheZip, System.IO.Compression.ZipArchiveMode.Read)
                    Dim entriesToExtract As New List(Of Tuple(Of System.IO.Compression.ZipArchiveEntry, String, String))
                    For Each entry In archive.Entries
                        Dim fullName As String = If(entry.FullName, "").Replace("\"c, "/"c)
                        If fullName = "" OrElse fullName.EndsWith("/"c) Then Continue For
                        If Not IsSafeRelativePath(fullName) Then Throw New Exception("分卷包含非法文件路径：" & fullName)
                        Dim relCombined As String = prefixPath & fullName
                        Dim destFull As String = SafeFullPath(archiveRoot, relCombined)
                        entriesToExtract.Add(Tuple.Create(entry, relCombined, destFull))
                    Next

                    Dim totalEntries As Integer = entriesToExtract.Count
                    Dim doneEntries As Integer = 0
                    For Each tup In entriesToExtract
                        Dim entry = tup.Item1
                        Dim relCombined As String = tup.Item2
                        Dim destFull As String = tup.Item3
                        Dim writeEntry As Boolean = target.ForceOverwrite
                        If Not writeEntry Then
                            If Not File.Exists(destFull) OrElse New FileInfo(destFull).Length <> entry.Length Then writeEntry = True
                        End If
                        If writeEntry Then
                            Dim destDir As String = Path.GetDirectoryName(destFull)
                            If Not Directory.Exists(destDir) Then Directory.CreateDirectory(destDir)
                            Dim tmpOut As String = destFull & ".aurora-extract-tmp"
                            Try
                                Using src As Stream = entry.Open()
                                Using dst As New FileStream(tmpOut, FileMode.Create, FileAccess.Write, FileShare.None)
                                    src.CopyTo(dst)
                                End Using
                                End Using
                                If File.Exists(destFull) Then File.Delete(destFull)
                                File.Move(tmpOut, destFull)
                            Catch ex As Exception
                                Try
                                    If File.Exists(tmpOut) Then File.Delete(tmpOut)
                                Catch
                                End Try
                                Throw
                            End Try
                        End If
                        installedList.Add(relCombined)
                        doneEntries += 1
                        If doneEntries Mod 150 = 0 OrElse doneEntries = totalEntries Then
                            Dim curDone As Integer = doneEntries
                            RunInUi(Sub() FrmMain?.SetAuroraUpdateProgressText("正在解压 " & title & "：" & curDone & " / " & totalEntries & " 个文件…"))
                        End If
                    Next
                End Using

                Dim filesJ As New JArray()
                For Each p In installedList
                    filesJ.Add(p)
                Next
                newBundles(key) = New JObject From {
                    {"sha256", sha},
                    {"targetDir", targetDir},
                    {"files", filesJ}
                }
                changedBundles += 1
            Catch ex As Exception
                errors.Add(title & " 分卷处理失败（" & FriendlyError(ex) & "）")
                ' 失败分卷沿用旧状态记录（不写入新清单），下次同步重试
                If oldBundles(key) IsNot Nothing Then newBundles(key) = CType(oldBundles(key), JObject).DeepClone()
            End Try
        Next

        ' 清理“以前由分卷安装、但本次任何分卷都不再包含”的跟踪文件；绝不碰未跟踪的文件。
        Dim newTracked As New HashSet(Of String)(StringComparer.OrdinalIgnoreCase)
        For Each prop In newBundles.Properties()
            Dim bj As JObject = TryCast(prop.Value, JObject)
            Dim fa As JArray = TryCast(bj?("files"), JArray)
            If fa Is Nothing Then Continue For
            For Each ft As JToken In fa
                newTracked.Add(ft.ToString())
            Next
        Next
        Dim oldTracked As New HashSet(Of String)(StringComparer.OrdinalIgnoreCase)
        For Each prop In oldBundles.Properties()
            Dim bj As JObject = TryCast(prop.Value, JObject)
            Dim fa As JArray = TryCast(bj?("files"), JArray)
            If fa Is Nothing Then Continue For
            For Each ft As JToken In fa
                oldTracked.Add(ft.ToString())
            Next
        Next

        Dim removedFiles As Integer = 0
        For Each oldRel In oldTracked
            If newTracked.Contains(oldRel) Then Continue For
            If Not IsSafeRelativePath(oldRel) Then Continue For
            Try
                Dim fullPath As String = SafeFullPath(rootDir, oldRel)
                If File.Exists(fullPath) Then
                    File.Delete(fullPath)
                    removedFiles += 1
                End If
            Catch ex As Exception
                Logger.Warn(ex, "清理旧分卷文件失败（可能被占用）：" & oldRel)
            End Try
        Next

        state("bundles") = newBundles
        state("bundlesRevision") = bRev
        Return changedBundles + If(removedFiles > 0, 1, 0)
    End Function

    Private Function SyncServers(rootDir As String, sObj As JObject, state As JObject, errors As List(Of String)) As Boolean
        Dim sRev As Integer = If(sObj Is Nothing OrElse sObj("revision") Is Nothing, 0, sObj("revision").ToObject(Of Integer)())
        Dim stateRev As Integer = If(state("serversRevision") Is Nothing, 0, state("serversRevision").ToObject(Of Integer)())
        If sRev = 0 OrElse sRev = stateRev Then Return False
        Try
            RunInUi(Sub() FrmMain?.SetAuroraUpdateProgressText("正在合并服务器列表（保留你原有的服务器）…"))
            Dim items As JArray = TryCast(sObj("items"), JArray)
            If items Is Nothing Then items = New JArray()
            Dim changed As Boolean = False
            If items.Count > 0 Then changed = AuroraNbtServers.MergeServerList(Path.Combine(rootDir, "servers.dat"), items)
            state("serversRevision") = sRev
            Return True
        Catch ex As Exception
            errors.Add("服务器列表合并失败（" & FriendlyError(ex) & "）")
            Return False
        End Try
    End Function

    Public Function ReadLocalSyncSummary(rootDir As String) As String
        Try
            Dim state As JObject = LoadState(rootDir)
            Dim m As JObject = TryCast(state("mod"), JObject)
            Dim t As JObject = TryCast(state("texture"), JObject)
            Dim mRev As Integer = If(m?("revision") Is Nothing, 0, m("revision").ToObject(Of Integer)())
            Dim tRev As Integer = If(t?("revision") Is Nothing, 0, t("revision").ToObject(Of Integer)())
            Dim mCount As Integer = If(TryCast(m?("files"), JObject) Is Nothing, 0, CType(m("files"), JObject).Count)
            Dim tCount As Integer = If(TryCast(t?("files"), JObject) Is Nothing, 0, CType(t("files"), JObject).Count)
            Dim bRev As Integer = If(state("bundlesRevision") Is Nothing, 0, state("bundlesRevision").ToObject(Of Integer)())
            Dim sRev As Integer = If(state("serversRevision") Is Nothing, 0, state("serversRevision").ToObject(Of Integer)())
            Dim bObj As JObject = TryCast(state("bundles"), JObject)
            Dim bCount As Integer = If(bObj Is Nothing, 0, bObj.Count)
            Return "本机同步记录：Mod r" & mRev & "（" & mCount & " 个） · 材质 r" & tRev & " · 基础分卷 r" & bRev & "（" & bCount & " 个） · 服务器列表 r" & sRev
        Catch ex As Exception
            Return "读取本机同步状态失败。"
        End Try
    End Function

    Public Sub OpenFolderInExplorer(folder As String)
        Try
            If String.IsNullOrWhiteSpace(folder) Then Throw New Exception("目录为空")
            Directory.CreateDirectory(folder)
            System.Diagnostics.Process.Start(New System.Diagnostics.ProcessStartInfo(folder) With {.UseShellExecute = True})
        Catch ex As Exception
            Hint("无法打开文件夹：" & FriendlyError(ex), HintType.Red)
        End Try
    End Sub

End Module
