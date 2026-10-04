# AWS S3 Meeting Recording Setup

This guide explains how to configure Amazon S3 for storing IntelliMeet meeting
recordings.

## Architecture

For this project:

- **Amazon S3** stores the actual audio/video recording files.
- **LiveKit Egress** records the LiveKit meeting and uploads the MP4 directly
  to S3.
- **MongoDB** stores meeting metadata, the S3 object key, and the recording
  lifecycle status.

Recordings are stored using this key format:

```text
meetings/<meeting-id>/<timestamp>.mp4
```

The S3 bucket should remain private. Do not make meeting recordings publicly
readable.

## 1. Create an S3 bucket

1. Sign in to the [AWS Management Console](https://console.aws.amazon.com/).
2. Search for and open **S3**.
3. Select **Create bucket**.
4. Configure the bucket:

   ```text
   Bucket name: intellimeet-meeting-recordings-yourname
   AWS Region: Choose the region closest to your users
   ```

   S3 bucket names must be globally unique. For example:

   ```text
   intellimeet-meeting-recordings-ali-2026
   ```

5. Under **Object Ownership**, select:

   ```text
   ACLs disabled
   Bucket owner enforced
   ```

6. Under **Block Public Access**, keep all options enabled:

   ```text
   Block all public access
   ```

7. Enable default encryption:

   ```text
   Encryption type: SSE-S3
   ```

8. Bucket versioning can remain disabled for this FYP.
9. Select **Create bucket**.

Do not use a public bucket for meeting recordings.

## 2. Create the IAM policy

Create a policy that permits the recording uploader to write only inside the
`meetings/` prefix.

1. Open **IAM** in the AWS Console.
2. Select **Policies**.
3. Select **Create policy**.
4. Open the **JSON** tab.
5. Replace the policy content with the following.
6. Replace `YOUR_BUCKET_NAME` with the exact S3 bucket name.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListBucketForMultipartUploads",
      "Effect": "Allow",
      "Action": [
        "s3:ListBucket",
        "s3:ListBucketMultipartUploads"
      ],
      "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME"
    },
    {
      "Sid": "WriteMeetingRecordings",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME/meetings/*"
    }
  ]
}
```

7. Select **Next**.
8. Set the policy name:

   ```text
   IntelliMeetMeetingRecordingsPolicy
   ```

9. Select **Create policy**.

This policy allows uploads only to:

```text
meetings/*
```

It does not permit deletion of objects or access to unrelated S3 data.

## 3. Create an IAM user for the backend

For an FYP deployment running outside AWS:

1. In IAM, select **Users**.
2. Select **Create user**.
3. Set the username:

   ```text
   intellimeet-recording-uploader
   ```

4. Do not enable AWS Console access for this user.
5. Select **Next**.
6. Choose **Attach policies directly**.
7. Search for and select:

   ```text
   IntelliMeetMeetingRecordingsPolicy
   ```

8. Select **Create user**.

Do not use AWS root account credentials in the application.

### Production recommendation

If the backend is deployed on an AWS service such as Elastic Beanstalk, ECS,
EC2, or Lambda, prefer an IAM role attached to that service instead of storing
long-lived access keys. The environment variables below are suitable for the
current external LiveKit Egress integration.

## 4. Create an access key

If an IAM user is being used:

1. Open the IAM user.
2. Open the **Security credentials** tab.
3. Find **Access keys**.
4. Select **Create access key**.
5. Select:

   ```text
   Application running outside AWS
   ```

6. Confirm the warning.
7. Select **Create access key**.
8. Save both values securely:

   ```text
   Access key ID
   Secret access key
   ```

The secret access key is shown only once.

Never put these values in:

- Frontend source code
- `frontend/.env`
- GitHub
- Committed files
- Public documentation
- Screenshots or issue reports

## 5. Configure backend environment variables

Add the following variables to the backend deployment environment:

```env
MEETING_RECORDINGS_S3_BUCKET=YOUR_BUCKET_NAME
MEETING_RECORDINGS_S3_REGION=YOUR_BUCKET_REGION
MEETING_RECORDINGS_S3_ACCESS_KEY=YOUR_ACCESS_KEY_ID
MEETING_RECORDINGS_S3_SECRET=YOUR_SECRET_ACCESS_KEY
MEETING_RECORDINGS_S3_SESSION_TOKEN=
```

Example:

```env
MEETING_RECORDINGS_S3_BUCKET=intellimeet-meeting-recordings-ali-2026
MEETING_RECORDINGS_S3_REGION=us-east-1
MEETING_RECORDINGS_S3_ACCESS_KEY=AKIAxxxxxxxxxxxxxxxx
MEETING_RECORDINGS_S3_SECRET=your-secret-access-key
MEETING_RECORDINGS_S3_SESSION_TOKEN=
```

The project includes these variables in:

```text
backend/.env.example
```

Set the variables using the secret/environment-variable settings of the
hosting provider. Do not commit real credentials to the repository.

## 6. Confirm LiveKit configuration

The backend must also have valid LiveKit configuration:

```env
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your-livekit-api-key
LIVEKIT_API_SECRET=your-livekit-api-secret
```

All three values are required for recording.

LiveKit Egress must be enabled for the LiveKit project. In LiveKit Cloud:

1. Open the LiveKit project.
2. Open project settings.
3. Find **Egress** or **Recording**.
4. Enable recording/egress if it is not already enabled.

## 7. Configure the LiveKit webhook

Configure a LiveKit webhook pointing to:

```text
https://YOUR_BACKEND_DOMAIN/api/livekit/webhook
```

The backend uses the webhook to process events including:

```text
participant_joined
room_finished
egress_ended
egress_failed
```

For local development, LiveKit cannot normally reach:

```text
http://localhost:3001
```

Use a publicly accessible HTTPS backend URL or an HTTPS development tunnel.

The webhook is important because it lets MongoDB receive the final recording
status after LiveKit completes or fails the S3 upload.

## 8. Restart or redeploy the backend

After configuring the environment variables, fully restart the backend.

For local development:

```powershell
cd "D:\FYP Final Valuation\FYP-IntelliMeet\FYP-IntelliMeet\backend"
npm start
```

For a hosted deployment, save the environment variables and redeploy or
restart the backend service.

## 9. Test a recording

1. Start the backend.
2. Start the frontend.
3. Create a meeting.
4. Join the meeting with at least one participant.
5. Keep the meeting active for at least 30 seconds.
6. End the meeting.
7. Open the S3 bucket in the AWS Console.
8. Open the `meetings/` prefix.

An uploaded object should look similar to:

```text
meetings/abc-defg-hij/2026-10-03T18-45-00-000Z.mp4
```

The MongoDB meeting document should eventually contain a recording state
similar to:

```json
{
  "recording": {
    "status": "COMPLETED",
    "objectKey": "meetings/abc-defg-hij/2026-10-03T18-45-00-000Z.mp4"
  }
}
```

## 10. Recording status values

The expected recording status flow is:

```text
NOT_CONFIGURED
STARTING
RECORDING
STOPPING
COMPLETED
```

If recording fails, the status becomes:

```text
FAILED
```

Check backend logs for errors such as:

```text
[Meeting] recording start failed
[Meeting] recording stop failed
[LiveKit] startRecording failed
```

## 11. Configure cost protection

The AWS credits can be protected with an S3 lifecycle rule:

1. Open the S3 bucket.
2. Open the **Management** tab.
3. Select **Create lifecycle rule**.
4. Apply the rule to:

   ```text
   meetings/
   ```

5. For example, configure:

   ```text
   Move to Standard-IA after 30 days
   Delete after 365 days
   ```

For an FYP, recordings can instead be deleted after 90 days if long-term
retention is not needed.

Also configure an AWS budget:

1. Open **Billing and Cost Management**.
2. Open **Budgets**.
3. Create a monthly cost budget.
4. Set a warning amount such as:

   ```text
   $5 or $10
   ```

5. Add an email address for notifications.

## 12. Security notes

- Keep the S3 bucket private.
- Keep all public access block settings enabled.
- Never use root account access keys.
- Never expose AWS credentials to the frontend.
- Never commit real credentials to Git.
- Restrict the IAM policy to the `meetings/*` prefix.
- Do not add `s3:*` permissions unless there is a specific requirement.
- Add a protected backend endpoint with a short-lived presigned URL if users
  later need playback or download.

## Current project limitation

The current implementation stores recordings in S3 but does not yet provide a
frontend playback or download button. This is intentional: recordings remain
private by default. Playback can be added later through an authenticated
backend endpoint that creates a temporary S3 presigned URL.
