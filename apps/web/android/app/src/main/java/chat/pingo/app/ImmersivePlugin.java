package chat.pingo.app;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.os.Build;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Full screen for a film: the status bar and the back / home bar go away, the
 * picture runs edge to edge (into the notch too), and a swipe from the edge
 * brings the bars back for a moment - the way YouTube and Netflix do it.
 *
 * <ul>
 *   <li>{@code enter({ landscape })}: bars hidden. With {@code landscape} the
 *       screen also turns sideways and stays there (the "rotate" tap), whatever
 *       the phone's auto-rotate setting.</li>
 *   <li>{@code exit()}: bars back, notch back to normal, rotation back to
 *       whatever the phone wants.</li>
 * </ul>
 *
 * PINGO TV calls it; nothing else should hold the bars hidden.
 */
@CapacitorPlugin(name = "Immersive")
public class ImmersivePlugin extends Plugin {

    private Integer cutoutBefore;

    @PluginMethod
    public void enter(PluginCall call) {
        boolean landscape = Boolean.TRUE.equals(call.getBoolean("landscape", false));
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            Window window = activity.getWindow();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams params = window.getAttributes();
                if (cutoutBefore == null) cutoutBefore = params.layoutInDisplayCutoutMode;
                params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(params);
            }
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
            bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            bars.hide(WindowInsetsCompat.Type.systemBars());
            if (landscape) activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            call.resolve();
        });
    }

    @PluginMethod
    public void exit(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            Window window = activity.getWindow();
            WindowCompat.getInsetsController(window, window.getDecorView()).show(WindowInsetsCompat.Type.systemBars());
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && cutoutBefore != null) {
                WindowManager.LayoutParams params = window.getAttributes();
                params.layoutInDisplayCutoutMode = cutoutBefore;
                window.setAttributes(params);
                cutoutBefore = null;
            }
            activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            call.resolve();
        });
    }
}
