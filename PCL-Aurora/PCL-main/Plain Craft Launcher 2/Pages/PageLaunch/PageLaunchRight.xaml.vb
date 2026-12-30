Imports System.Threading.Tasks
Imports System.Windows.Threading
Imports Newtonsoft.Json.Linq

Public Class PageLaunchRight
    Implements IRefreshable

    Private annTimer As DispatcherTimer
    Private loadingAnn As Boolean = False

    Public Sub New()
        InitializeComponent()
    End Sub

    Private Sub Init() Handles Me.Loaded
        PanBack.ScrollToHome()
        PanLog.Visibility = If(ModeDebug, Visibility.Visible, Visibility.Collapsed)
        If annTimer Is Nothing Then
            annTimer = New DispatcherTimer() With {.Interval = TimeSpan.FromSeconds(60)}
            AddHandler annTimer.Tick, AddressOf AnnTimerTick
        End If
        annTimer.Start()
        LoadAnnouncements()
    End Sub

    Private Sub UnloadPage() Handles Me.Unloaded
        If annTimer IsNot Nothing Then annTimer.Stop()
    End Sub

    Private Sub AnnTimerTick(sender As Object, e As EventArgs)
        If FrmMain IsNot Nothing AndAlso FrmMain.PageCurrent = FormMain.PageType.Launch Then LoadAnnouncements()
    End Sub

    Public Sub RefreshReplaceArguments()
        If FrmMain IsNot Nothing AndAlso FrmMain.PageCurrent = FormMain.PageType.Launch Then LoadAnnouncements()
    End Sub

    Public Sub ForceRefresh() Implements IRefreshable.Refresh
        LoadAnnouncements()
    End Sub

    Private Sub BtnRefreshAnn_Click() Handles BtnRefreshAnn.Click
        LoadAnnouncements()
    End Sub

    Public Sub LoadAnnouncements()
        If loadingAnn Then Return
        loadingAnn = True
        If PanCustom.Children.Count = 0 Then ShowStatusText("正在加载公告…")
        Task.Run(Sub()
                     Try
                         Dim items As JArray = AuroraSync.FetchAnnouncements()
                         RunInUi(Sub()
                                     loadingAnn = False
                                     RenderAnnouncements(items)
                                 End Sub)
                     Catch ex As Exception
                         Logger.Warn(ex, "拉取后台公告失败")
                         Dim msg As String = ex.Message
                         RunInUi(Sub()
                                     loadingAnn = False
                                     PanCustom.Children.Clear()
                                     ShowStatusText("暂时无法获取公告：" & msg & vbCrLf & vbCrLf & "请确认「新设置」中的后台地址正确且后台已启动，然后点击右上角刷新按钮重试。")
                                 End Sub)
                     End Try
                 End Sub)
    End Sub

    Private Sub ShowStatusText(text As String)
        If PanCustom Is Nothing Then Return
        PanCustom.Children.Clear()
        Dim tb As New TextBlock With {
            .Text = text,
            .FontSize = 12.5,
            .TextWrapping = TextWrapping.Wrap,
            .Margin = New Thickness(4, 4, 4, 4),
            .LineHeight = 20
        }
        tb.SetResourceReference(TextBlock.ForegroundProperty, "ColorBrushGray3")
        PanCustom.Children.Add(tb)
    End Sub

    Private Sub RenderAnnouncements(items As JArray)
        If PanCustom Is Nothing Then Return
        PanCustom.Children.Clear()
        If items Is Nothing OrElse items.Count = 0 Then
            ShowStatusText("暂无公告。管理员在后台发布公告后会显示在这里。")
            Return
        End If
        For Each token As JToken In items
            Dim item As JObject = TryCast(token, JObject)
            If item Is Nothing Then Continue For
            Dim border As New Border With {
                .CornerRadius = New CornerRadius(6),
                .Padding = New Thickness(13, 11, 13, 11),
                .Margin = New Thickness(0, 0, 0, 10),
                .BorderThickness = New Thickness(1)
            }
            border.SetResourceReference(Border.BorderBrushProperty, "ColorBrush6")
            border.SetResourceReference(Border.BackgroundProperty, "ColorBrush8")

            Dim sp As New StackPanel()

            Dim topGrid As New Grid()
            Dim colTitle As New ColumnDefinition() With {.Width = New GridLength(1, GridUnitType.Star)}
            Dim colBadge As New ColumnDefinition() With {.Width = GridLength.Auto}
            topGrid.ColumnDefinitions.Add(colTitle)
            topGrid.ColumnDefinitions.Add(colBadge)

            Dim titleTb As New TextBlock With {
                .Text = If(item("title")?.ToString(), "未命名公告"),
                .FontSize = 14,
                .FontWeight = FontWeights.SemiBold,
                .TextWrapping = TextWrapping.Wrap
            }
            titleTb.SetResourceReference(TextBlock.ForegroundProperty, "ColorBrush1")
            topGrid.Children.Add(titleTb)

            Dim tagText As String = ""
            Dim pinned As Boolean = False
            Try : pinned = item("pinned") IsNot Nothing AndAlso item("pinned").ToObject(Of Boolean)() : Catch : End Try
            Dim severity As String = If(item("severity")?.ToString(), "info")
            If pinned Then tagText = "置顶"
            If tagText = "" AndAlso severity = "critical" Then tagText = "重要"
            If tagText = "" AndAlso severity = "warning" Then tagText = "注意"
            If tagText <> "" Then
                Dim tagTb As New TextBlock With {
                    .Text = tagText,
                    .FontSize = 11,
                    .Margin = New Thickness(10, 1, 0, 0),
                    .VerticalAlignment = VerticalAlignment.Top
                }
                tagTb.SetResourceReference(TextBlock.ForegroundProperty, "ColorBrush3")
                Grid.SetColumn(tagTb, 1)
                topGrid.Children.Add(tagTb)
            End If
            sp.Children.Add(topGrid)

            Dim publishedAt As String = If(item("publishedAt")?.ToString(), "")
            Dim dt As DateTime
            If publishedAt <> "" AndAlso DateTime.TryParse(publishedAt, dt) Then
                Dim metaTb As New TextBlock With {
                    .Text = dt.ToString("yyyy-MM-dd HH:mm"),
                    .FontSize = 11,
                    .Margin = New Thickness(0, 3, 0, 7)
                }
                metaTb.SetResourceReference(TextBlock.ForegroundProperty, "ColorBrushGray3")
                sp.Children.Add(metaTb)
            End If

            Dim bodyTb As New TextBlock With {
                .Text = AuroraSync.HtmlToPlainText(If(item("bodyHtml")?.ToString(), "")),
                .FontSize = 12.5,
                .TextWrapping = TextWrapping.Wrap,
                .LineHeight = 20
            }
            bodyTb.SetResourceReference(TextBlock.ForegroundProperty, "ColorBrush1")
            sp.Children.Add(bodyTb)

            border.Child = sp
            PanCustom.Children.Add(border)
        Next
    End Sub

End Class
