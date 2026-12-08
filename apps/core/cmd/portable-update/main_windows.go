package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var replaceFileW = windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")
var messageBoxW = windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW")

func replaceFile(target, replacement, backup string) error {
	targetPath, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	replacementPath, err := windows.UTF16PtrFromString(replacement)
	if err != nil {
		return err
	}
	var backupPath *uint16
	if backup != "" {
		backupPath, err = windows.UTF16PtrFromString(backup)
		if err != nil {
			return err
		}
	}
	ok, _, callErr := replaceFileW.Call(
		uintptr(unsafe.Pointer(targetPath)),
		uintptr(unsafe.Pointer(replacementPath)),
		uintptr(unsafe.Pointer(backupPath)),
		0, 0, 0,
	)
	if ok == 0 {
		return callErr
	}
	return nil
}

func waitForProcess(variable, executable string) error {
	pid, err := strconv.ParseUint(os.Getenv(variable), 10, 32)
	if err != nil || pid == 0 {
		return fmt.Errorf("invalid %s", variable)
	}
	access := uint32(windows.SYNCHRONIZE)
	if executable != "" {
		access |= windows.PROCESS_QUERY_LIMITED_INFORMATION
	}
	process, err := windows.OpenProcess(access, false, uint32(pid))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil // The process has already exited.
	}
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)

	if executable != "" {
		image := make([]uint16, 32768)
		size := uint32(len(image))
		if err := windows.QueryFullProcessImageName(process, 0, &image[0], &size); err != nil {
			state, waitErr := windows.WaitForSingleObject(process, 0)
			if waitErr == nil && state == windows.WAIT_OBJECT_0 {
				return nil
			}
			return err
		}
		if !strings.EqualFold(filepath.Clean(windows.UTF16ToString(image[:size])), filepath.Clean(executable)) {
			return nil
		}
	}

	state, err := windows.WaitForSingleObject(process, 30_000)
	if err != nil {
		return err
	}
	if state != windows.WAIT_OBJECT_0 {
		return fmt.Errorf("timed out waiting for PID %d to exit", pid)
	}
	return nil
}

func launch(executable, ready, expectedVersion string) (*exec.Cmd, error) {
	command := exec.Command(executable)
	command.Dir = filepath.Dir(executable)
	for _, variable := range os.Environ() {
		name, _, _ := strings.Cut(variable, "=")
		switch strings.ToUpper(name) {
		case "PORTABLE_EXECUTABLE_FILE", "PORTABLE_EXECUTABLE_DIR", "PORTABLE_EXECUTABLE_APP_FILENAME",
			"MEDIAGO_UPDATE_READY", "MEDIAGO_UPDATE_EXPECT_VERSION":
			continue
		}
		command.Env = append(command.Env, variable)
	}
	if ready != "" {
		command.Env = append(command.Env, "MEDIAGO_UPDATE_READY="+ready, "MEDIAGO_UPDATE_EXPECT_VERSION="+expectedVersion)
	}
	return command, command.Start()
}

func logUpdate(path, message string) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return
	}
	defer file.Close()
	fmt.Fprintf(file, "%s %s\n", time.Now().Format(time.RFC3339), message)
}

func runUpdate(executable, staged, version, logPath string) error {
	folder := filepath.Dir(staged)
	if !filepath.IsAbs(executable) || !filepath.IsAbs(staged) || version == "" ||
		!strings.EqualFold(filepath.Dir(folder), filepath.Dir(executable)) ||
		!strings.HasPrefix(filepath.Base(folder), ".mediago-update-") ||
		!strings.EqualFold(filepath.Base(staged), "MediaGo.exe") {
		return errors.New("invalid portable update paths")
	}
	for _, file := range []string{executable, staged} {
		info, err := os.Stat(file)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("not a regular executable: %s", file)
		}
	}
	ready := filepath.Join(folder, "ready.txt")
	helperReady := filepath.Join(folder, "helper-started.txt")
	backup := filepath.Join(folder, "previous.exe")

	logUpdate(logPath, "Native update helper started.")
	if err := os.WriteFile(helperReady, []byte("ready"), 0600); err != nil {
		return err
	}
	logUpdate(logPath, "Waiting for MediaGo and the old portable launcher to exit.")
	if err := waitForProcess("MEDIAGO_UPDATE_PID", ""); err != nil {
		return fmt.Errorf("waiting for MediaGo: %w", err)
	}
	if err := waitForProcess("MEDIAGO_UPDATE_LAUNCHER_PID", executable); err != nil {
		return fmt.Errorf("waiting for portable launcher: %w", err)
	}

	for attempt := 0; ; attempt++ {
		err := replaceFile(executable, staged, backup)
		if err == nil {
			break
		}
		if attempt == 39 || (!errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED)) {
			return fmt.Errorf("replacing the portable EXE: %w", err)
		}
		time.Sleep(500 * time.Millisecond)
	}

	restore := func(reason error) error {
		if err := replaceFile(executable, backup, ""); err != nil {
			return fmt.Errorf("%v; could not restore previous EXE: %w", reason, err)
		}
		previous, err := launch(executable, "", "")
		if err != nil {
			return fmt.Errorf("%v; could not launch previous EXE: %w", reason, err)
		}
		_ = previous.Process.Release()
		logUpdate(logPath, "Restored and started the previous version.")
		return reason
	}
	newApp, err := launch(executable, ready, version)
	if err != nil {
		return restore(fmt.Errorf("starting the replacement: %w", err))
	}
	logUpdate(logPath, fmt.Sprintf("Started the new portable launcher (PID %d). Waiting for the main window.", newApp.Process.Pid))
	exited := make(chan error, 1)
	go func() { exited <- newApp.Wait() }()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	timeout := time.NewTimer(90 * time.Second)
	defer timeout.Stop()
	for {
		if content, err := os.ReadFile(ready); err == nil && string(content) == version {
			logUpdate(logPath, "The new MediaGo main window confirmed startup.")
			for _, file := range []string{backup, helperReady, ready} {
				if err := os.Remove(file); err != nil {
					return fmt.Errorf("cleaning update files: %w", err)
				}
			}
			if err := os.Remove(folder); err != nil {
				return fmt.Errorf("cleaning update directory: %w", err)
			}
			logUpdate(logPath, "Removed the update package and backup.")
			return nil
		}
		select {
		case err := <-exited:
			return restore(fmt.Errorf("the new MediaGo launcher exited before reporting ready: %v", err))
		case <-timeout.C:
			return errors.New("the new MediaGo window did not report ready; the backup was kept")
		case <-ticker.C:
		}
	}
}

func main() {
	executable := os.Getenv("MEDIAGO_UPDATE_EXE")
	logPath := filepath.Join(filepath.Dir(executable), "MediaGo-update.log")
	err := runUpdate(executable, os.Getenv("MEDIAGO_UPDATE_STAGED"), os.Getenv("MEDIAGO_UPDATE_EXPECT_VERSION"), logPath)
	if err == nil {
		return
	}
	logUpdate(logPath, err.Error())
	if os.Getenv("MEDIAGO_UPDATE_TEST") != "1" {
		message, _ := windows.UTF16PtrFromString(err.Error() + "\n\nLog: " + logPath)
		title, _ := windows.UTF16PtrFromString("MediaGo Update")
		messageBoxW.Call(0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(title)), 0x10)
	}
	os.Exit(1)
}
