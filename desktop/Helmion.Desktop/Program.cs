using Velopack;

namespace Helmion.Desktop;

/// <summary>
/// A custom entry point exists for exactly one reason: Velopack must run
/// before anything else in the process. VelopackApp.Build().Run() handles
/// the install/update hooks Velopack's own tooling invokes (first run,
/// updated, obsolete, uninstall) and returns immediately on an ordinary
/// launch. WPF's generated entry point could not offer that first line, so
/// Main lives here and the project sets StartupObject to this class.
/// </summary>
public static class Program
{
    [STAThread]
    public static void Main()
    {
        VelopackApp.Build().Run();

        var app = new App();
        app.InitializeComponent();
        app.Run();
    }
}
