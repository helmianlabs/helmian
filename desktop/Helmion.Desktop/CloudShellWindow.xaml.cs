using System.Windows;

namespace Helmion.Desktop;

/// <summary>
/// The desktop app's main surface: helmian.cloud itself, in a WebView2.
///
/// Troy's rule (2026-12-03): the desktop must look and operate exactly like
/// the browser version, its code downstream from the cloud. The native
/// MainWindow kept a hand-maintained parity ledger against the cloud and
/// lagged it by a month of commits; a hosted surface cannot drift, because
/// there is only one front end. The native window still exists for the
/// PC-specific work a browser cannot do (pairing, Herald, hands panels)
/// and opens from the chrome bar above; the window chrome is the allowed
/// platform difference.
/// </summary>
public partial class CloudShellWindow : Window
{
    private MainWindow? _consoleWindow;

    public CloudShellWindow()
    {
        InitializeComponent();
    }

    /// <summary>The cloud origin, resolved exactly as the Herald relay resolves it.</summary>
    internal static Uri CloudOrigin =>
        Uri.TryCreate(
            Environment.GetEnvironmentVariable("HELMION_REMOTE_CONTROL_ORIGIN"),
            UriKind.Absolute,
            out var origin)
        && origin.Scheme == Uri.UriSchemeHttps
            ? origin
            : new Uri("https://helmian.cloud");

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        try
        {
            await CloudView.EnsureCoreWebView2Async();
            CloudView.Source = CloudOrigin;
        }
        catch (Exception ex)
        {
            ServiceStatus.Text = $"Web view unavailable: {ex.Message}";
        }
    }

    /// <summary>Lets App report the named-pipe service state on the chrome bar.</summary>
    public void SetLocalServiceStatus(string status)
    {
        ServiceStatus.Text = $"Local service: {status}";
    }

    private void OpenConsole_Click(object sender, RoutedEventArgs e)
    {
        if (_consoleWindow is null)
        {
            _consoleWindow = new MainWindow();
            _consoleWindow.Closed += (_, _) => _consoleWindow = null;
        }

        _consoleWindow.Show();
        _consoleWindow.Activate();
    }
}
