Public Class PageAuroraSetupRight
    Implements IRefreshable

    Private loadingUi As Boolean = False

    Public Sub New()
        InitializeComponent()
    End Sub

    Private Sub PageLoaded() Handles Me.Loaded
        loadingUi = True
        TxtServerUrl.Text = AuroraSync.GetServerUrl()
        TxtGameDir.Text = Settings.Get(Of String)("AuroraGameDir")
        If String.IsNullOrWhiteSpace(TxtGameDir.Text) Then TxtGameDir.Text = McFolderSelected
        TxtMsClientId.Text = Settings.Get(Of String)("AuroraMsClientId")
        ChkAutoCheck.Checked = Settings.Get(Of Boolean)("AuroraAutoCheck")
        loadingUi = False
        RefreshSyncStatusText()
        RefreshGameInfo()
        If FrmAuroraSetupLeft IsNot Nothing Then FrmAuroraSetupLeft.RefreshMiniInfo()
    End Sub

    Public Sub ForceRefresh() Implements IRefreshable.Refresh
        RefreshSyncStatusText()
        RefreshGameInfo()
    End Sub

    Public Sub ScrollToSection(index As Integer)
        Try
            Dim card As FrameworkElement = Nothing
            Select Case index
                Case 0 : card = CardServer
                Case 1 : card = CardSync
                Case 2 : card = CardGame
                Case 3 : card = CardLogin
            End Select
            If card IsNot Nothing Then card.BringIntoView()
        Catch ex As Exception
            Logger.Warn(ex, "滚动到设置分区失败")
        End Try
    End Sub

    Private Function BrushOf(hex As String) As SolidColorBrush
        Return New SolidColorBrush(CType(ColorConverter.ConvertFromString(hex), Color))
    End Function

    Public Sub SetServerStatus(text As String, success As Boolean)
        If LabServerStatus Is Nothing Then Return
        LabServerStatus.Text = text
        LabServerStatus.Foreground = BrushOf(If(success, "#1A8A50", "#D9534F"))
    End Sub

    Public Sub SetSyncResult(text As String, success As Boolean)
        If LabSyncStatus Is Nothing Then Return
        LabSyncStatus.Text = text
        LabSyncStatus.Foreground = BrushOf(If(success, "#1A8A50", "#D9534F"))
    End Sub

    Public Sub RefreshSyncStatusText()
        If LabSyncStatus Is Nothing Then Return
        Dim gameDir As String = AuroraSync.GetTargetGameDir()
        Dim localInfo As String = AuroraSync.ReadLocalSyncSummary(gameDir)
        SetSyncResult("Mod 保存目录：" & Path.Combine(gameDir, "mods") & vbCrLf &
                      "材质保存目录：" & Path.Combine(gameDir, "resourcepacks") & vbCrLf &
                      localInfo, True)
    End Sub

    Public Sub RefreshGameInfo()
        If LabGameInfo Is Nothing Then Return
        Dim verText As String = If(McInstanceSelected Is Nothing, "未检测到本地可用版本（请确认所选目录下 versions 文件夹中有完整版本）", McInstanceSelected.Name & "（自动识别）")
        LabGameInfo.Text = "当前游戏目录：" & AuroraSync.GetTargetGameDir() & vbCrLf & "当前识别版本：" & verText
    End Sub

    Private Sub BtnSaveOnly_Click() Handles BtnSaveOnly.Click
        Dim normalized As String = AuroraSync.NormalizeServerUrl(TxtServerUrl.Text)
        TxtServerUrl.Text = normalized
        Settings.Set("AuroraServerUrl", normalized)
        LabServerStatus.Text = "后台地址已保存：" & normalized
        LabServerStatus.Foreground = BrushOf("#1A8A50")
        If FrmAuroraSetupLeft IsNot Nothing Then FrmAuroraSetupLeft.RefreshMiniInfo()
    End Sub

    Private Sub BtnSaveServer_Click() Handles BtnSaveServer.Click
        TxtServerUrl.Text = AuroraSync.NormalizeServerUrl(TxtServerUrl.Text)
        LabServerStatus.Text = "正在测试连接…"
        LabServerStatus.Foreground = BrushOf("#666666")
        AuroraSync.SaveAndTestServer(TxtServerUrl.Text)
        If FrmAuroraSetupLeft IsNot Nothing Then FrmAuroraSetupLeft.RefreshMiniInfo()
    End Sub

    Private Sub BtnSettingsCheckUpdate_Click() Handles BtnSettingsCheckUpdate.Click
        AuroraSync.ManualCheck()
    End Sub

    Private Sub BtnSettingsSyncNow_Click() Handles BtnSettingsSyncNow.Click
        SetSyncResult("正在同步 Mod 与材质，请稍候…", True)
        AuroraSync.SyncAllNow()
    End Sub

    Private Sub BtnOpenMods_Click() Handles BtnOpenMods.Click
        AuroraSync.OpenFolderInExplorer(Path.Combine(AuroraSync.GetTargetGameDir(), "mods"))
    End Sub

    Private Sub BtnOpenTextures_Click() Handles BtnOpenTextures.Click
        AuroraSync.OpenFolderInExplorer(Path.Combine(AuroraSync.GetTargetGameDir(), "resourcepacks"))
    End Sub

    Private Sub ChkAutoCheck_Change() Handles ChkAutoCheck.Change
        If loadingUi Then Return
        Settings.Set("AuroraAutoCheck", ChkAutoCheck.Checked)
    End Sub

    Private Sub BtnBrowseGameDir_Click() Handles BtnBrowseGameDir.Click
        Try
            Dim selected = Dialogs.SelectFolder("选择 .minecraft 游戏文件夹（包含 versions 子文件夹）", False).FirstOrDefault()
            If Not String.IsNullOrWhiteSpace(selected) Then TxtGameDir.Text = selected
        Catch ex As Exception
            Logger.Warn(ex, "打开目录选择框失败")
        End Try
    End Sub

    Private Sub BtnApplyGameDir_Click() Handles BtnApplyGameDir.Click
        Dim folder As String = TxtGameDir.Text.Trim()
        If folder = "" Then
            Hint("请先填写或选择游戏目录。", HintType.Red)
            Return
        End If
        If Not System.IO.Directory.Exists(folder) Then
            Hint("目录不存在：" & folder, HintType.Red)
            Return
        End If
        folder = PathUtils.AddSlashSuffix(PathUtils.ForCompare(folder))
        If Not System.IO.Directory.Exists(Path.Combine(folder, "versions")) Then
            If System.IO.Directory.Exists(Path.Combine(folder, ".minecraft", "versions")) Then
                folder = PathUtils.AddSlashSuffix(Path.Combine(folder, ".minecraft"))
            Else
                Hint("所选目录下未找到 versions 文件夹，请选择 .minecraft 目录。", HintType.Red)
                Return
            End If
        End If
        TxtGameDir.Text = folder
        Settings.Set("AuroraGameDir", folder)
        McFolderSelected = folder
        LabGameInfo.Text = "正在扫描游戏版本…"
        FrmLaunchLeft?.ApplyGameFolder(folder)
        Hint("已切换游戏目录并重新识别版本", HintType.Green)
    End Sub

    Private Sub BtnOpenGameDir_Click() Handles BtnOpenGameDir.Click
        AuroraSync.OpenFolderInExplorer(AuroraSync.GetTargetGameDir())
    End Sub

    Private Sub BtnSaveClientId_Click() Handles BtnSaveClientId.Click
        Dim cid As String = TxtMsClientId.Text.Trim()
        Settings.Set("AuroraMsClientId", cid)
        Hint(If(cid = "", "已恢复为内置默认 Client ID", "微软 OAuth Client ID 已保存，下次登录生效"), HintType.Green)
    End Sub

    Private Sub BtnGoLaunchLogin_Click() Handles BtnGoLaunchLogin.Click
        FrmMain.PageChange(FormMain.PageType.Launch)
    End Sub

End Class
