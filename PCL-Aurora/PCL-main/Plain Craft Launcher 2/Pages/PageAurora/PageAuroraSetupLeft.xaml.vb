Public Class PageAuroraSetupLeft

    Public Sub New()
        InitializeComponent()
    End Sub

    Private Sub LoadedLeft() Handles Me.Loaded
        RefreshMiniInfo()
        ' 同步顶部“新设置”勾选状态
        If FrmMain IsNot Nothing AndAlso FrmMain.PageCurrent = FormMain.PageType.Setup Then
            If FrmMain.BtnTitleSelect3 IsNot Nothing Then FrmMain.BtnTitleSelect3.SetChecked(True, False, False)
        End If
    End Sub

    Public Sub RefreshMiniInfo()
        Try
            Dim gameDir As String = AuroraSync.GetTargetGameDir()
            Dim verName As String = If(McInstanceSelected Is Nothing, "未识别到版本", McInstanceSelected.Name)
            LabMiniInfo.Text = "后台：" & AuroraSync.GetServerUrl() & vbCrLf & vbCrLf & "版本：" & verName & vbCrLf & "同步目录：" & gameDir
        Catch ex As Exception
            LabMiniInfo.Text = "Aurora 定制版"
        End Try
    End Sub

    Private Sub PageCheck(sender As MyListItem, e As EventArgs) Handles ItemServer.Check, ItemSync.Check, ItemGame.Check, ItemLogin.Check
        If sender.Tag Is Nothing Then Return
        If FrmMain IsNot Nothing AndAlso FrmMain.PageCurrent <> FormMain.PageType.Setup Then Return
        FrmAuroraSetupRight?.ScrollToSection(CInt(sender.Tag))
    End Sub

End Class
