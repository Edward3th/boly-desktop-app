// A stand-in for a game: a window that takes a moment to save when it closes.
//
//   Game.exe <save file> [launcher] [stubborn] [anything else]
//
// launcher: has no window; starts the game with the other arguments and waits.
// stubborn: refuses to close.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows.Forms;

class Game : Form
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Contains("launcher"))
        {
            var rest = args.Where(arg => arg != "launcher").Select(arg => "\"" + arg + "\"");
            var game = new ProcessStartInfo(Application.ExecutablePath, string.Join(" ", rest));
            game.UseShellExecute = false;
            Process.Start(game).WaitForExit();
            return 0;
        }
        Application.Run(new Game(args));
        return 0;
    }

    Game(string[] args)
    {
        var save = args[0];
        Text = "Boly test game";
        // Off the screen, but a normal window: Windows doesn't pass the request
        // to close on to one that isn't in the taskbar.
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-2000, -2000);
        Size = new Size(120, 60);
        Shown += delegate
        {
            File.WriteAllLines(save + ".starting", new[] { Process.GetCurrentProcess().Id.ToString() }.Concat(args));
            File.Move(save + ".starting", save + ".open");
        };
        FormClosing += delegate (object sender, FormClosingEventArgs e)
        {
            if (args.Contains("stubborn"))
            {
                e.Cancel = true;
                return;
            }
            Thread.Sleep(700);
            File.WriteAllText(save, "saved");
        };
    }

    // It opens without taking the focus from whoever is using the computer.
    protected override bool ShowWithoutActivation { get { return true; } }
}
